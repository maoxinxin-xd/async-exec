import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createExecutor, defineCapability, StoreInUseError, type ExecutorOptions } from "../src/index.js";
import { IndexedDBStore } from "../src/indexeddb.js";
import { runStoreConformance, sampleRecord } from "../src/testing.js";
import { waitFor } from "./helpers.js";

/** Node 20 / 22 没有 Web Locks：只实现 ifAvailable 独占 */
const held = new Set<string>();
const locks = {
  async request(name: string, _opts: unknown, fn: (lock: object | null) => Promise<unknown>) {
    if (held.has(name)) return fn(null);
    held.add(name);
    try {
      return await fn({ name });
    } finally {
      held.delete(name);
    }
  },
};
const setNavigator = (value: unknown) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
setNavigator({ locks });

let seq = 0;
const dbName = () => `test-${++seq}`;

runStoreConformance("IndexedDBStore", { create: () => IndexedDBStore.open(dbName()) });

const cap = defineCapability({
  id: "t.job",
  input: { type: "object", properties: { p: { type: "string" } } },
  http: {
    submit: { method: "POST", url: "https://x.example/jobs", body: "{{input}}" },
    poll: { method: "GET", url: "https://x.example/jobs/{{remoteId}}", intervalMs: 10, backoff: 1 },
  },
  completion: { mode: "poll", remoteId: "$.id", status: { path: "$.state", map: { RUN: "running", DONE: "succeeded" } }, result: "$.out" },
});

/** 模拟上游；submit 可替换成挂起，用来在请求途中“关页” */
function upstream() {
  const net = {
    submits: 0,
    done: false,
    submit: async (): Promise<Response> => Response.json({ id: "r-1" }),
    fetch: (async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        net.submits++;
        return net.submit();
      }
      return Response.json(net.done ? { state: "DONE", out: { ok: true } } : { state: "RUN" });
    }) as typeof fetch,
  };
  return net;
}
async function session(name: string, opts: Partial<ExecutorOptions>) {
  const store = await IndexedDBStore.open(name);
  const ex = await createExecutor({ store, ...opts }, [cap]);
  return {
    store,
    ex,
    /** 关页：不改任务状态 */
    async leave() {
      ex.stop();
      await store.close();
    },
  };
}

describe("IndexedDBStore：打开与关闭", () => {
  it("同名库只能打开一次（StoreInUseError），关闭后可重开且数据还在；不同库名互相隔离", async () => {
    const name = dbName();
    const a = await IndexedDBStore.open(name);
    await a.insert(sampleRecord("t1"));
    await assert.rejects(IndexedDBStore.open(name), StoreInUseError);
    const other = await IndexedDBStore.open(dbName());
    assert.equal(await other.get("t1"), undefined);
    await other.close();

    const write = a.update("t1", { pollCount: 7 });
    await a.close(); // 已开始的写入先提交
    assert.equal((await write)!.pollCount, 7);
    await assert.rejects(async () => a.get("t1"), /closed/);
    const b = await IndexedDBStore.open(name);
    assert.equal((await b.get("t1"))!.pollCount, 7);
    await b.close();
  });

  it("没有 Web Locks 时拒绝独占打开；exclusive: false 由宿主负责单实例", async () => {
    setNavigator({});
    try {
      await assert.rejects(IndexedDBStore.open(dbName()), /Web Locks/);
      await (await IndexedDBStore.open(dbName(), { exclusive: false })).close();
    } finally {
      setNavigator({ locks });
    }
  });

  it("库名已被其他数据库占用时报错，并释放独占", async () => {
    const name = dbName();
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("mine");
      r.onsuccess = () => (r.result.close(), resolve());
      r.onerror = () => reject(r.error);
    });
    for (let i = 0; i < 2; i++) await assert.rejects(IndexedDBStore.open(name), /dedicated database name/);
  });

  it("omitDebug：不保存上游响应快照，其余字段不变", async () => {
    const s = await IndexedDBStore.open(dbName(), { omitDebug: true });
    await s.insert(sampleRecord("t1", { debug: { body: "signed-url" } }));
    const r = (await s.update("t1", { status: "running", remoteId: "r-1", debug: { body: "signed-url" } }))!;
    assert.ok(!("debug" in r));
    assert.deepEqual(await s.get("t1"), sampleRecord("t1", { status: "running", remoteId: "r-1" }));
    await s.close();
  });
});

describe("IndexedDBStore：写入失败", () => {
  const put = IDBObjectStore.prototype.put;
  afterEach(() => {
    IDBObjectStore.prototype.put = put;
  });
  /** 配额不足：匹配的写入抛错 */
  const failWhen = (match: (rec: any) => boolean) => {
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, row: any, ...rest: []) {
      if (match(row.record)) throw new DOMException("no space", "QuotaExceededError");
      return put.call(this, row, ...rest);
    };
  };

  it("如实抛出，原记录不变", async () => {
    const s = await IndexedDBStore.open(dbName());
    await s.insert(sampleRecord("t1"));
    failWhen(() => true);
    await assert.rejects(async () => s.update("t1", { status: "running" }), { name: "QuotaExceededError" });
    assert.equal((await s.get("t1"))!.status, "pending");
    await s.close();
  });

  it("写不下 submitting 就不发请求 → failed；已接单但存不下 remoteId → unknown，不重发", async () => {
    const net = upstream();
    const s = await session(dbName(), { fetch: net.fetch });
    failWhen((r) => r.submitting);
    const a = await s.ex.submit("t.job", {});
    assert.equal((await s.ex.wait(a.taskId, { timeoutMs: 2000 }))!.status, "failed");
    assert.equal(net.submits, 0);

    failWhen((r) => r.status === "running");
    const b = await s.ex.submit("t.job", {});
    const t = (await s.ex.wait(b.taskId, { timeoutMs: 2000 }))!;
    assert.deepEqual([t.status, t.error!.code], ["unknown", "OUTCOME_UNKNOWN"]);
    assert.equal(net.submits, 1);
    await s.leave();
  });
});

describe("IndexedDBStore：关页后重开", () => {
  it("running 任务自动继续轮询到完成，只提交一次；clientRequestId 仍能去重", async () => {
    const name = dbName();
    const net = upstream();
    const first = await session(name, { fetch: net.fetch });
    const { taskId } = await first.ex.submit("t.job", { p: "x" }, { clientRequestId: "k" });
    await waitFor(async () => (await first.ex.get(taskId))?.status === "running");
    await first.leave();

    net.done = true;
    const second = await session(name, { fetch: net.fetch });
    assert.equal((await second.ex.submit("t.job", { p: "x" }, { clientRequestId: "k" })).taskId, taskId);
    await waitFor(async () => (await second.ex.get(taskId))?.status === "succeeded");
    assert.deepEqual((await second.ex.get(taskId))!.result, { ok: true });
    await second.leave();

    const third = await session(name, { fetch: net.fetch });
    assert.equal((await third.ex.get(taskId))!.status, "succeeded");
    await third.leave();
    assert.equal(net.submits, 1);
  });

  it("提交途中关页 → unknown，绝不重发；对账给出 remoteId 后接上轮询", async () => {
    const name = dbName();
    const net = upstream();
    net.submit = () => new Promise(() => {});
    const first = await session(name, { fetch: net.fetch });
    const { taskId } = await first.ex.submit("t.job", {});
    await waitFor(() => net.submits === 1);
    await first.leave();

    net.done = true;
    const second = await session(name, { fetch: net.fetch });
    assert.equal((await second.ex.get(taskId))!.status, "unknown");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(net.submits, 1);
    await second.ex.resolve(taskId, { outcome: "track", remoteId: "r-1" });
    assert.equal((await second.ex.wait(taskId, { timeoutMs: 2000 }))!.status, "succeeded");
    assert.equal(net.submits, 1);
    await second.leave();
  });
});
