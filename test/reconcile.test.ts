import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { Executor, ResolveError, createExecutor, type CapabilityDef, type ExecutorOptions, type Task } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";

const sent: Array<{ url: string; method: string }> = [];
let reply: (url: string, method: string) => Response = () => json(500, { e: 1 });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), method: String(init?.method) });
  return reply(String(url), String(init?.method));
};
const live: Executor[] = [];
afterEach(() => {
  while (live.length) live.pop()!.stop();
  sent.length = 0;
  reply = () => json(500, { e: 1 });
});

/** 同步能力：5xx 且非幂等 → 结果不明（unknown） */
const syncCap = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "s",
  input: { type: "object", properties: { a: { type: "string" } } },
  output: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
  http: { submit: { method: "POST", url: "https://h.example.com/gen", body: "{{input}}" } },
  completion: { mode: "sync" },
  policy: { submitTimeoutMs: 1000 },
  ...over,
});
/** 轮询能力：提交响应里找不到 remoteId → unknown（上游已接单但无法追踪） */
const pollCap = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "p",
  input: { type: "object", properties: {} },
  http: {
    submit: { method: "POST", url: "https://h.example.com/jobs", body: {} },
    poll: { method: "GET", url: "https://h.example.com/jobs/{{remoteId}}", intervalMs: 5, backoff: 1, maxIntervalMs: 5 },
  },
  completion: { mode: "poll", remoteId: "$.id", status: { path: "$.s", map: { run: "running", done: "succeeded", err: "failed" } }, result: "$.out" },
  ...over,
});
async function mk(def: CapabilityDef, opts: Partial<ExecutorOptions> = {}) {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts }, [def]);
  live.push(ex);
  return ex;
}
async function unknownTask(ex: Executor, id: string, params: unknown = {}): Promise<Task> {
  const { taskId } = await ex.submit(id, params);
  const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
  assert.equal(t.status, "unknown", JSON.stringify(t.error));
  return t;
}

describe("resolve：给 unknown 任务一个确定的结论", () => {
  it("succeeded：提供结果，按 output Schema 校验，清掉错误，记录审计信息，发出 update 事件", async () => {
    const ex = await mk(syncCap());
    const t = await unknownTask(ex, "s");
    assert.equal(t.error!.code, "OUTCOME_UNKNOWN");
    const events: string[] = [];
    ex.on("update", (u: Task) => u.id === t.id && events.push(u.status));
    const done = await ex.resolve(t.id, { outcome: "succeeded", result: { url: "https://cdn.example/manual.png" }, note: "在上游控制台找到了这张图", by: "alice" });
    assert.equal(done.status, "succeeded");
    assert.deepEqual(done.result, { url: "https://cdn.example/manual.png" });
    assert.equal(done.error, undefined);
    assert.equal(done.progress, 1);
    assert.ok(done.finishedAt);
    assert.deepEqual({ ...done.resolution!, at: 0 }, { outcome: "succeeded", note: "在上游控制台找到了这张图", by: "alice", at: 0 });
    assert.ok(done.resolution!.at >= t.createdAt);
    assert.deepEqual(events, ["succeeded"]);
    assert.equal((await ex.get(t.id))!.status, "succeeded"); // 已落库
    assert.equal((await ex.list({ status: "unknown" })).items.length, 0);
    assert.equal(sent.length, 1); // 对账不会向上游发任何请求
  });
  it("succeeded：结果不符合 output Schema / 缺结果 / 不可序列化 → ResolveError，任务保持 unknown 不变", async () => {
    const ex = await mk(syncCap());
    const t = await unknownTask(ex, "s");
    await assert.rejects(ex.resolve(t.id, { outcome: "succeeded", result: { nope: 1 } }), (e: unknown) => e instanceof ResolveError && /does not match the output schema: .*url/.test((e as Error).message));
    await assert.rejects(ex.resolve(t.id, { outcome: "succeeded", result: undefined }), /needs a result/);
    const circular: any = {};
    circular.self = circular;
    await assert.rejects(ex.resolve(t.id, { outcome: "succeeded", result: circular }), /not JSON-serializable/);
    const still = (await ex.get(t.id))!;
    assert.equal(still.status, "unknown");
    assert.equal(still.resolution, undefined);
  });
  it("failed：确认上游没执行 → failed，可安全重新提交；必须写依据；错误结构一致", async () => {
    const ex = await mk(syncCap());
    const t = await unknownTask(ex, "s");
    await assert.rejects(ex.resolve(t.id, { outcome: "failed", note: "  " }), /needs a note/);
    const done = await ex.resolve(t.id, { outcome: "failed", note: "上游控制台 12:00–12:10 没有这个请求，用量没有增加", by: "bob" });
    assert.equal(done.status, "failed");
    assert.equal(done.error!.code, "UPSTREAM_REJECTED");
    assert.equal(done.error!.acceptedByUpstream, false);
    assert.equal(done.error!.retryable, true);
    assert.equal(done.error!.nextAction, "retry");
    assert.match(done.error!.message, /Reconciled as not executed upstream: 上游控制台 12:00–12:10 没有这个请求/);
    assert.equal(done.resolution!.outcome, "failed");
    assert.equal(done.resolution!.by, "bob");
  });
  it("只能对 unknown 操作：其他状态、不存在的任务、重复对账都报清楚", async () => {
    const ex = await mk(syncCap());
    const t = await unknownTask(ex, "s");
    await ex.resolve(t.id, { outcome: "failed", note: "确认没执行" });
    await assert.rejects(ex.resolve(t.id, { outcome: "failed", note: "再来一次" }), (e: unknown) => e instanceof ResolveError && /is "failed"; only tasks in "unknown" can be resolved/.test((e as Error).message));
    await assert.rejects(ex.resolve("00000000-0000-7000-8000-000000000000", { outcome: "failed", note: "x" }), /not found/);
    reply = () => json(200, { url: "u" });
    const ok = await ex.submit("s", {});
    const done = (await ex.wait(ok.taskId, { timeoutMs: 3000 }))!;
    assert.equal(done.status, "succeeded");
    await assert.rejects(ex.resolve(ok.taskId, { outcome: "failed", note: "x" }), /is "succeeded"/);
  });
  it("参数校验：未知 outcome / note、by 类型与长度 / 非对象", async () => {
    const ex = await mk(syncCap());
    const t = await unknownTask(ex, "s");
    await assert.rejects(ex.resolve(t.id, { outcome: "maybe" } as any), /unknown outcome "maybe" \(use succeeded, failed or track\)/);
    await assert.rejects(ex.resolve(t.id, { outcome: "failed", note: 5 as any }), /note must be a string/);
    await assert.rejects(ex.resolve(t.id, { outcome: "failed", note: "x".repeat(2001) }), /at most 2000/);
    await assert.rejects(ex.resolve(t.id, { outcome: "failed", note: "ok", by: "y".repeat(201) }), /by must be a string of at most 200/);
    await assert.rejects(ex.resolve(t.id, null as any), /needs \{ outcome/);
    assert.equal((await ex.get(t.id))!.status, "unknown");
  });
  it("track 只适用于轮询能力；同步能力给 remoteId 会被拒绝", async () => {
    const ex = await mk(syncCap());
    const t = await unknownTask(ex, "s");
    await assert.rejects(ex.resolve(t.id, { outcome: "track", remoteId: "J1" }), /only applies to poll-mode capabilities/);
  });
});

describe("resolve(track)：确认上游有这个任务，接上继续轮询", () => {
  const noIdReply = (url: string) => (url.endsWith("/jobs") ? json(202, { nothing: true }) : json(200, { s: "done", out: { ok: true } }));
  it("unknown → running → 用给定的 remoteId 轮询 → succeeded；记录审计信息", async () => {
    reply = noIdReply;
    const ex = await mk(pollCap());
    const t = await unknownTask(ex, "p");
    assert.match(t.error!.message, /no remote id was found/);
    const tracked = await ex.resolve(t.id, { outcome: "track", remoteId: "  J-from-console  ", note: "控制台里能看到这个任务", by: "carol" });
    assert.equal(tracked.status, "running");
    assert.equal(tracked.remoteId, "J-from-console"); // 去掉首尾空白
    assert.equal(tracked.error, undefined);
    assert.equal(tracked.finishedAt, undefined);
    const done = (await ex.wait(t.id, { timeoutMs: 4000 }))!;
    assert.equal(done.status, "succeeded");
    assert.deepEqual(done.result, { ok: true });
    assert.equal(done.resolution!.outcome, "track");
    assert.equal(done.resolution!.by, "carol");
    assert.ok(sent.some((s) => s.method === "GET" && s.url.endsWith("/jobs/J-from-console")));
    assert.equal(sent.filter((s) => s.method === "POST").length, 1); // 不会重新提交
  });
  it("缺 remoteId → ResolveError，任务不变", async () => {
    reply = noIdReply;
    const ex = await mk(pollCap());
    const t = await unknownTask(ex, "p");
    await assert.rejects(ex.resolve(t.id, { outcome: "track", remoteId: " " }), /needs the upstream remoteId/);
    await assert.rejects(ex.resolve(t.id, { outcome: "track" } as any), /needs the upstream remoteId/);
    assert.equal((await ex.get(t.id))!.status, "unknown");
  });
  it("接上后重新占用并发名额：并发上限 1 时，新任务排队等它完成", async () => {
    let tracked = false;
    reply = (url, method) => {
      if (url.endsWith("/jobs") && method === "POST") return tracked ? json(200, { id: "NEW" }) : json(202, { nothing: true });
      if (url.endsWith("/jobs/SLOW")) return json(200, { s: "run" }); // 一直在跑
      return json(200, { s: "done", out: { ok: true } });
    };
    const ex = await mk(pollCap({ policy: { concurrency: 1 } }));
    const t = await unknownTask(ex, "p");
    tracked = true;
    await ex.resolve(t.id, { outcome: "track", remoteId: "SLOW" });
    const next = await ex.submit("p", {});
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await ex.get(next.taskId))!.status, "pending"); // 名额被接上的任务占着
    await ex.cancel(t.id);
    assert.equal((await ex.wait(next.taskId, { timeoutMs: 4000 }))!.status, "succeeded");
  });
  it("对账后重启：接上的任务从存储恢复轮询并完成", async () => {
    const dir = mkdtempSync(join(tmpdir(), "async-exec-resolve-"));
    try {
      reply = noIdReply;
      const s1 = new SqliteStore(join(dir, "t.db"));
      const ex1 = await createExecutor({ store: s1, fetch: fakeFetch }, [pollCap()]);
      const t = await unknownTask(ex1, "p");
      await ex1.resolve(t.id, { outcome: "track", remoteId: "J-restart", by: "dave" });
      ex1.stop(); // “崩溃”：轮询还没来得及发生
      s1.close();
      const s2 = new SqliteStore(join(dir, "t.db"));
      const ex2 = await createExecutor({ store: s2, fetch: fakeFetch });
      live.push(ex2);
      const done = (await ex2.wait(t.id, { timeoutMs: 4000 }))!;
      assert.equal(done.status, "succeeded");
      assert.equal(done.resolution!.by, "dave");
      assert.ok(sent.some((s) => s.url.endsWith("/jobs/J-restart")));
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolution 的存储与旧库迁移", () => {
  it("旧库没有 resolution 列 → 打开时自动补上；旧数据可读；新记录可存取 resolution", () => {
    const dir = mkdtempSync(join(tmpdir(), "async-exec-mig2-"));
    try {
      const path = join(dir, "old.db");
      const old = new Database(path);
      old.exec(`
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, capability_id TEXT NOT NULL, scenario TEXT, capability_version TEXT NOT NULL, capability_snapshot TEXT NOT NULL,
          status TEXT NOT NULL, submitting INTEGER NOT NULL DEFAULT 0, input TEXT, client_request_id TEXT, remote_id TEXT, progress REAL,
          result TEXT, error TEXT, remote_cancelled INTEGER, debug TEXT, submit_attempts INTEGER NOT NULL DEFAULT 0,
          poll_count INTEGER NOT NULL DEFAULT 0, poll_failures INTEGER NOT NULL DEFAULT 0, next_poll_at INTEGER, deadline_at INTEGER,
          created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER);
        INSERT INTO tasks (id, capability_id, capability_version, capability_snapshot, status, input, created_at, updated_at)
        VALUES ('old-1', 'cap', '1', '{}', 'unknown', '{}', 1, 1);`);
      old.close();
      const s = new SqliteStore(path);
      assert.equal(s.get("old-1")!.resolution, undefined);
      const rec = s.update("old-1", { status: "failed", resolution: { outcome: "failed", note: "n", by: "x", at: 5 } }, { onlyIfStatusIn: ["unknown"] })!;
      assert.deepEqual(rec.resolution, { outcome: "failed", note: "n", by: "x", at: 5 });
      s.close();
      const s2 = new SqliteStore(path); // 再次打开：迁移幂等
      assert.equal(s2.get("old-1")!.resolution!.by, "x");
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
