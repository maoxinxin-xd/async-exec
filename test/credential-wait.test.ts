import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createExecutor, defineCapability, MemoryStore, type Executor, type ExecutorOptions, type Store, type Task } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { waitFor } from "./helpers.js";

const cap = defineCapability({
  id: "t.auth",
  input: { type: "object", properties: {} },
  secrets: { KEY: { description: "控制台里的密钥" } },
  http: {
    submit: { method: "POST", url: "https://x.example/jobs", headers: { authorization: "Bearer {{secret.KEY}}" }, body: {} },
    poll: { method: "GET", url: "https://x.example/jobs/{{remoteId}}", headers: { authorization: "Bearer {{secret.KEY}}" }, intervalMs: 10, backoff: 1 },
  },
  completion: { mode: "poll", remoteId: "$.id", status: { path: "$.state", map: { RUN: "running", DONE: "succeeded" } }, result: "$.out" },
  policy: { deadlineMs: 60_000 },
});

function setup() {
  const keys = new Map<string, string>([["a", "key-a"], ["b", "key-b"]]);
  const net = { submits: 0, polls: [] as string[], done: false };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization")!;
    if (init.method === "POST") return Response.json({ id: `r-${++net.submits}` });
    net.polls.push(auth);
    if (!auth.startsWith("Bearer key-")) return Response.json({}, { status: 401 });
    return Response.json(net.done ? { state: "DONE", out: 1 } : { state: "RUN" });
  }) as typeof fetch;
  const opts = (store: Store, over: Partial<ExecutorOptions> = {}): ExecutorOptions => ({
    store,
    fetch: fetchImpl,
    secrets: (_name, ctx) => keys.get(ctx?.scope?.account ?? ""),
    onCredentialFailure: "wait",
    ...over,
  });
  return { keys, net, opts };
}
const open: Executor[] = [];
async function start(o: ExecutorOptions) {
  const ex = await createExecutor(o, [cap]);
  open.push(ex);
  return ex;
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const running = (ex: Executor, id: string) => waitFor(async () => (await ex.get(id))?.status === "running");
const waiting = (ex: Executor, id: string) => waitFor(async () => (await ex.get(id))?.waitingForCredentials);

describe("轮询缺凭证时等待（onCredentialFailure: wait）", () => {
  afterEach(() => {
    for (const ex of open.splice(0)) ex.stop();
  });

  for (const [name, mk] of [["MemoryStore", () => new MemoryStore()], ["SqliteStore", () => new SqliteStore(":memory:")]] as Array<[string, () => Store]>) {
    it(`${name}：重启后缺密钥的任务不发请求、不占槽位；补齐后沿用原 taskId 完成，只提交一次`, async () => {
      const { keys, net, opts } = setup();
      const store = mk();
      const first = await start(opts(store));
      const a = await first.submit("t.auth", {}, { scope: { account: "a" } });
      await running(first, a.taskId);
      first.stop();
      const before = net.polls.length;

      keys.delete("a");
      net.done = true;
      const ex = await start(opts(store, { maxConcurrency: 1 }));
      // 启动完成即可看到等待状态，不必等下一次轮询
      assert.deepEqual((await ex.list({ status: "running" })).items.map((t) => [t.id, t.waitingForCredentials?.reason, t.waitingForCredentials?.secret]), [[a.taskId, "missing_secret", "KEY"]]);
      const b = await ex.submit("t.auth", {}, { scope: { account: "b" } });
      assert.equal((await ex.wait(b.taskId, { timeoutMs: 2000 }))!.status, "succeeded");
      assert.ok(net.polls.slice(before).every((p) => p === "Bearer key-b"));

      assert.deepEqual(await ex.resumeWaiting(), [], "仍缺密钥时继续等待");
      keys.set("a", "key-a");
      assert.deepEqual(await ex.resumeWaiting({ scope: { account: "b" } }), []);
      assert.deepEqual(await ex.resumeWaiting({ scope: { account: "a" } }), [a.taskId]);
      const t = (await ex.wait(a.taskId, { timeoutMs: 2000 }))!;
      assert.equal(t.status, "succeeded");
      assert.equal(t.waitingForCredentials, undefined);
      assert.equal(net.submits, 2);
    });
  }

  it("密钥被上游拒绝：停止轮询而不是失败；每次 resumeWaiting 只再试一次；换对后完成", async () => {
    const { keys, net, opts } = setup();
    const ex = await start(opts(new MemoryStore()));
    const { taskId } = await ex.submit("t.auth", {}, { scope: { account: "a" } });
    await running(ex, taskId);
    const seen: Task[] = [];
    ex.on("update", (t: Task) => t.waitingForCredentials && seen.push(t));
    keys.set("a", "expired");
    assert.equal(((await waiting(ex, taskId)) as Task["waitingForCredentials"])!.reason, "auth_rejected");
    const rejected = () => net.polls.filter((p) => p === "Bearer expired").length;
    await pause(60);
    assert.equal(rejected(), 1);
    assert.equal(seen.length, 1);

    assert.deepEqual(await ex.resumeWaiting({ taskIds: [taskId] }), [taskId]);
    await waitFor(() => rejected() === 2);
    await waiting(ex, taskId);
    keys.set("a", "key-a2");
    net.done = true;
    await Promise.all([ex.resumeWaiting(), ex.resumeWaiting()]); // 并发恢复不会重复占槽
    assert.equal((await ex.wait(taskId, { timeoutMs: 2000 }))!.status, "succeeded");
    assert.equal(net.submits, 1);
  });

  it("旧密钥的轮询还在途时换密钥并唤醒：唤醒不丢，用新密钥继续", async () => {
    const { keys, net, opts } = setup();
    const o = opts(new MemoryStore());
    const inner = o.fetch!;
    let release: (() => void) | undefined;
    o.fetch = (async (url: string, init: RequestInit) => {
      const res = await inner(url, init);
      if (res.status === 401) await new Promise<void>((r) => (release = r));
      return res;
    }) as typeof fetch;
    const ex = await start(o);
    const { taskId } = await ex.submit("t.auth", {}, { scope: { account: "a" } });
    await running(ex, taskId);
    keys.set("a", "expired");
    await waitFor(() => release);
    keys.set("a", "key-a2");
    net.done = true;
    assert.deepEqual(await ex.resumeWaiting(), []);
    release!();
    assert.equal((await ex.wait(taskId, { timeoutMs: 2000 }))!.status, "succeeded");
  });

  it("恢复时写库失败：抛出错误，任务仍在等待，可再次唤醒", async () => {
    const { keys, net, opts } = setup();
    const store = new MemoryStore();
    const ex = await start(opts(store));
    const { taskId } = await ex.submit("t.auth", {}, { scope: { account: "a" } });
    await running(ex, taskId);
    keys.delete("a");
    await waiting(ex, taskId);
    keys.set("a", "key-a");
    net.done = true;
    const update = store.update;
    store.update = () => {
      throw new Error("disk full");
    };
    await assert.rejects(ex.resumeWaiting(), /disk full/);
    store.update = update;
    assert.ok((await ex.get(taskId))!.waitingForCredentials);
    assert.deepEqual(await ex.resumeWaiting(), [taskId]);
    assert.equal((await ex.wait(taskId, { timeoutMs: 2000 }))!.status, "succeeded");
  });

  it("等待和停机的时间不计入 deadline", async () => {
    const { keys, net, opts } = setup();
    let clock = Date.now();
    const store = new MemoryStore();
    const now = () => clock;
    const first = await start(opts(store, { now }));
    const ids: string[] = [];
    for (const account of ["a", "b"]) ids.push((await first.submit("t.auth", {}, { scope: { account } })).taskId);
    for (const id of ids) await running(first, id);
    first.stop();

    clock += 3_600_000;
    keys.delete("a");
    net.done = true;
    const ex = await start(opts(store, { now }));
    assert.equal((await ex.wait(ids[1]!, { timeoutMs: 2000 }))!.status, "succeeded", "停机时间");
    clock += 3_600_000;
    keys.set("a", "key-a");
    await ex.resumeWaiting();
    assert.equal((await ex.wait(ids[0]!, { timeoutMs: 2000 }))!.status, "succeeded", "等待时间");
  });

  it("等待中可以取消；pollOnce 视为主动重试", async () => {
    const { keys, net, opts } = setup();
    const ex = await start(opts(new MemoryStore()));
    const a = await ex.submit("t.auth", {}, { scope: { account: "a" } });
    const b = await ex.submit("t.auth", {}, { scope: { account: "b" } });
    for (const t of [a, b]) await running(ex, t.taskId);
    keys.clear();
    for (const t of [a, b]) await waiting(ex, t.taskId);
    const cancelled = (await ex.cancel(a.taskId))!;
    assert.deepEqual([cancelled.status, cancelled.remoteCancelled, cancelled.waitingForCredentials], ["cancelled", false, undefined]);
    assert.ok((await ex.pollOnce(b.taskId))!.waitingForCredentials);
    keys.set("b", "key-b");
    net.done = true;
    assert.equal((await ex.pollOnce(b.taskId))!.status, "succeeded");
    assert.deepEqual(await ex.resumeWaiting(), []);
  });

  it("默认行为不变：缺密钥 → failed(CONFIG)，被拒绝 → failed(AUTH)；stateless 不支持 wait", async () => {
    const { keys, opts } = setup();
    const ex = await start(opts(new MemoryStore(), { onCredentialFailure: undefined }));
    for (const [key, code] of [[undefined, "CONFIG"], ["bad", "AUTH"]] as const) {
      keys.set("a", "key-a");
      const { taskId } = await ex.submit("t.auth", {}, { scope: { account: "a" } });
      await running(ex, taskId);
      if (key) keys.set("a", key);
      else keys.delete("a");
      assert.equal((await ex.wait(taskId, { timeoutMs: 2000 }))!.error!.code, code);
    }
    await assert.rejects(createExecutor(opts(new MemoryStore(), { mode: "stateless" }), [cap]), /worker mode/);
  });
});
