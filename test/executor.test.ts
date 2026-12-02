import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { type CapabilityDef, type Executor } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { makeExec, tmpDb, waitFor } from "./helpers.js";
import { startVendor } from "./mock-vendor.js";

let vendor: Awaited<ReturnType<typeof startVendor>>;
before(async () => {
  vendor = await startVendor();
});
after(async () => {
  await vendor.close();
});

const running: Executor[] = [];
afterEach(() => {
  while (running.length) running.pop()!.stop();
  vendor.hits.length = 0;
});
const mk = async (...args: Parameters<typeof makeExec>) => {
  const r = await makeExec(...args);
  running.push(r.ex);
  return r;
};

// ───── 能力定义 ─────
const syncCap = (): CapabilityDef => ({
  id: "img.sync",
  secrets: { KEY: { description: "测试密钥" } },
  input: {
    type: "object",
    required: ["prompt"],
    properties: {
      prompt: { type: "string", minLength: 1 },
      seed: { type: "integer" },
      size: { type: "integer", default: 512 },
      tier: { enum: ["draft", "best"] },
      quality: { enum: ["low", "mid", "high"], default: "mid" },
      nested: { type: "object", properties: { a: { type: "string", default: "A" } } },
    },
  },
  intentMap: { tier: { draft: { quality: "low" }, best: { quality: "high" } } },
  http: {
    submit: {
      method: "POST",
      url: `${vendor.base}/sync`,
      headers: { Authorization: "Bearer {{secret.KEY}}" },
      body: { prompt: "{{input.prompt}}", quality: "{{input.quality}}", size: "{{input.size}}", seed: "{{input.seed?}}" },
    },
  },
  completion: { mode: "sync", result: "$.data" },
  policy: { submitTimeoutMs: 2000 },
});

const pollCap = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "img.async",
  input: { type: "object", required: ["prompt"], properties: { prompt: { type: "string" }, finishAfter: { type: "integer" }, fail: { type: "boolean" }, weird: { type: "boolean" } } },
  output: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
  http: {
    submit: { method: "POST", url: `${vendor.base}/jobs`, body: "{{input}}" },
    poll: { method: "GET", url: `${vendor.base}/jobs/{{remoteId}}`, intervalMs: 20, backoff: 1, maxIntervalMs: 20 },
    cancel: { method: "DELETE", url: `${vendor.base}/jobs/{{remoteId}}` },
  },
  completion: {
    mode: "poll",
    remoteId: "$.id",
    status: { path: "$.state", map: { RUNNING: "running", DONE: "succeeded", ERROR: "failed" } },
    result: "$.output",
    error: "$.message",
    progress: "$.pct",
  },
  ...over,
});

const raw = (path: string, policy: CapabilityDef["policy"] = {}): CapabilityDef => ({
  id: `raw.${path.slice(1)}${JSON.stringify(policy).length}`,
  input: { type: "object", properties: { x: { type: "integer" } } },
  http: { submit: { method: "POST", url: `${vendor.base}${path}`, body: "{{input}}" } },
  completion: { mode: "sync", result: "$.data" },
  policy: { submitTimeoutMs: 150, retryBaseMs: 5, retryMaxMs: 10, ...policy },
});

const secrets = (n: string) => (n === "KEY" ? "fake-secret-for-tests-001" : undefined);

describe("同步能力 & 默认值", () => {
  it("立即返回 uuid taskId，后台完成；默认值/意图映射/可选字段生效", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    const { taskId } = await ex.submit("img.sync", { prompt: "cat" });
    assert.match(taskId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "succeeded");
    const echo = (t.result as any).echo;
    assert.deepEqual(echo, { prompt: "cat", quality: "mid", size: 512 }); // seed 省略；默认值补全
    assert.equal(vendor.hits[0]!.headers.authorization, "Bearer fake-secret-for-tests-001");
  });

  it("优先级：调用方 > 部署层覆盖 > intentMap > Schema default", async () => {
    const { ex } = await mk([syncCap()], { secrets, defaults: { "img.sync": { size: 1024, tier: "best" } } });
    // 部署层 tier=best → intentMap → quality=high；size 用部署层值
    let t = (await ex.wait((await ex.submit("img.sync", { prompt: "a" })).taskId, { timeoutMs: 3000 }))!;
    assert.deepEqual((t.result as any).echo, { prompt: "a", quality: "high", size: 1024 });
    // 调用方显式传 quality 胜过 intentMap；显式 size 胜过部署层
    t = (await ex.wait((await ex.submit("img.sync", { prompt: "b", quality: "low", size: 64 })).taskId, { timeoutMs: 3000 }))!;
    assert.deepEqual((t.result as any).echo, { prompt: "b", quality: "low", size: 64 });
    // 调用方 tier=draft 胜过部署层 tier=best
    t = (await ex.wait((await ex.submit("img.sync", { prompt: "c", tier: "draft" })).taskId, { timeoutMs: 3000 }))!;
    assert.equal((t.result as any).echo.quality, "low");
  });

  it("嵌套对象默认值也生效", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    const { taskId } = await ex.submit("img.sync", { prompt: "x", nested: {} });
    const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
    assert.deepEqual(t.input, { prompt: "x", nested: { a: "A" }, size: 512, quality: "mid" });
  });
});

describe("校验：失败也返回 taskId", () => {
  it("缺必填字段 → failed(VALIDATION)，且没有发请求", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    const { taskId } = await ex.submit("img.sync", { size: 3 });
    const t = (await ex.get(taskId))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "VALIDATION");
    assert.match(t.error!.message, /prompt/);
    assert.equal(vendor.hits.length, 0);
  });

  it("未知字段严格拒绝（含嵌套）", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    let t = (await ex.get((await ex.submit("img.sync", { prompt: "a", bogus: 1 })).taskId))!;
    assert.equal(t.error!.code, "VALIDATION");
    assert.match(t.error!.message, /bogus/);
    t = (await ex.get((await ex.submit("img.sync", { prompt: "a", nested: { zzz: 1 } })).taskId))!;
    assert.equal(t.error!.code, "VALIDATION");
  });

  it("不做类型转换：'5' 不是整数", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    const t = (await ex.get((await ex.submit("img.sync", { prompt: "a", size: "5" })).taskId))!;
    assert.equal(t.status, "failed");
  });

  it("未注册的能力是编程错误，直接抛", async () => {
    const { ex } = await mk([]);
    await assert.rejects(ex.submit("nope", {}), /not registered/);
  });

  it("注册时就发现定义错误", async () => {
    const { ex } = await mk([]);
    assert.throws(() => ex.register({ ...pollCap(), completion: { mode: "poll" } }), /remoteId/);
    assert.throws(() => ex.register({ ...syncCap(), id: "bad id" }), /id must match/);
    assert.throws(() => ex.register({ ...syncCap(), input: { type: "object", properties: { a: { type: "nope" } } } }), /Invalid JSON Schema/);
  });
});

describe("轮询能力", () => {
  it("完整生命周期：pending→running→succeeded，带进度与输出校验", async () => {
    const { ex } = await mk([pollCap()]);
    const seen: string[] = [];
    ex.on("update", (t) => seen.push(`${t.status}${t.progress !== undefined ? `@${t.progress.toFixed(2)}` : ""}`));
    const { taskId } = await ex.submit("img.async", { prompt: "dog", finishAfter: 2 });
    const t = (await ex.wait(taskId, { timeoutMs: 5000 }))!;
    assert.equal(t.status, "succeeded");
    assert.match(t.remoteId!, /^job-/);
    assert.deepEqual(t.result, { url: `https://cdn.example/${t.remoteId}.png` });
    assert.equal(t.progress, 1);
    assert.ok(seen.includes("pending") && seen.some((s) => s.startsWith("running")));
    assert.ok(seen.some((s) => /^running@0\.[1-9]/.test(s)), `progress seen: ${seen}`);
  });

  it("远端任务失败 → failed(REMOTE_TASK_FAILED)，带远端信息", async () => {
    const { ex } = await mk([pollCap()]);
    const t = (await ex.wait((await ex.submit("img.async", { prompt: "x", finishAfter: 1, fail: true })).taskId, { timeoutMs: 5000 }))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "REMOTE_TASK_FAILED");
    assert.equal(t.error!.message, "model exploded");
    assert.equal(t.error!.acceptedByUpstream, true);
  });

  it("未映射的远端状态 → failed(RESULT_INVALID)，不无限轮询", async () => {
    const { ex } = await mk([pollCap()]);
    const t = (await ex.wait((await ex.submit("img.async", { prompt: "x", weird: true })).taskId, { timeoutMs: 5000 }))!;
    assert.equal(t.error!.code, "RESULT_INVALID");
    assert.match(t.error!.message, /SOMETHING_NEW/);
  });

  it("提交响应里找不到 remoteId → unknown（上游已接单但无法追踪）", async () => {
    const cap = pollCap({ id: "noid", http: { submit: { method: "POST", url: `${vendor.base}/noid` }, poll: pollCap().http!.poll } });
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit("noid", { prompt: "x" })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "unknown");
    assert.equal(t.error!.acceptedByUpstream, true);
  });

  it("输出不符合 output Schema → failed(RESULT_INVALID)", async () => {
    const cap = pollCap({ id: "badout", output: { type: "object", required: ["nope"] } });
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit("badout", { prompt: "x", finishAfter: 0 })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "RESULT_INVALID");
  });

  it("超过 deadline → failed(TIMEOUT)，并尽力取消远端", async () => {
    const cap = pollCap({ id: "slow", policy: { deadlineMs: 150 } });
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit("slow", { prompt: "x", finishAfter: 1000 })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.error!.code, "TIMEOUT");
    assert.equal(t.remoteCancelled, true);
    assert.equal(vendor.count(`/jobs/${t.remoteId}`, "DELETE"), 1);
  });
});

describe("重试与结果不明（不盲目重发）", () => {
  it("429 + Retry-After：自动重试后成功", async () => {
    const cap = raw("/flaky");
    const { ex } = await mk([cap]);
    const taskId = (await ex.submit(cap.id, { x: 1 })).taskId;
    const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "succeeded");
    assert.equal(vendor.count("/flaky"), 3);
  });

  it("非幂等 + 超时 → unknown，且只发了 1 次", async () => {
    const cap = raw("/hang");
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit(cap.id, { x: 1 })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "unknown");
    assert.equal(t.error!.code, "OUTCOME_UNKNOWN");
    assert.equal(t.error!.acceptedByUpstream, "unknown");
    assert.equal(vendor.count("/hang"), 1);
  });

  it("幂等 + 超时 → 带同一个幂等键重试，耗尽后 unknown", async () => {
    const cap = raw("/hang", { idempotent: true, idempotencyKeyHeader: "Idempotency-Key", maxSubmitAttempts: 3 });
    const { ex } = await mk([cap]);
    const { taskId } = await ex.submit(cap.id, { x: 1 });
    const t = (await ex.wait(taskId, { timeoutMs: 4000 }))!;
    assert.equal(t.status, "unknown");
    assert.equal(vendor.count("/hang"), 3);
    assert.ok(vendor.hits.every((h) => h.headers["idempotency-key"] === taskId));
  });

  it("非幂等 + 500 → unknown，不重发", async () => {
    const cap = raw("/boom");
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit(cap.id, { x: 1 })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "unknown");
    assert.equal(t.error!.httpStatus, 500);
    assert.equal(vendor.count("/boom"), 1);
  });

  it("rejectOn5xx（上游保证 5xx=未接单）→ 重试直到耗尽，判 failed", async () => {
    const cap = raw("/boom", { rejectOn5xx: true, maxSubmitAttempts: 2 });
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit(cap.id, { x: 1 })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "UPSTREAM_ERROR");
    assert.equal(t.error!.acceptedByUpstream, false);
    assert.equal(vendor.count("/boom"), 2);
  });

  it("403 → failed(AUTH)，不重试", async () => {
    const cap = raw("/forbidden");
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit(cap.id, { x: 1 })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.error!.code, "AUTH");
    assert.equal(vendor.count("/forbidden"), 1);
  });

  it("连接被拒（确定没发出去）→ 即使非幂等也重试，耗尽后 failed(NETWORK)", async () => {
    const cap = raw("/x");
    // 取一个刚关闭的端口：连接必然被拒
    const { createServer } = await import("node:net");
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as import("node:net").AddressInfo).port;
    await new Promise((r) => probe.close(r));
    cap.http!.submit.url = `http://127.0.0.1:${port}/x`;
    cap.id = "refused";
    const { ex } = await mk([cap]);
    const t = (await ex.wait((await ex.submit("refused", { x: 1 })).taskId, { timeoutMs: 4000 }))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "NETWORK");
    assert.equal(t.error!.acceptedByUpstream, false);
  });

  it("缺密钥 → failed(CONFIG)，没有发请求", async () => {
    const { ex } = await mk([syncCap()], { secrets: () => undefined });
    const t = (await ex.wait((await ex.submit("img.sync", { prompt: "a" })).taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.error!.code, "CONFIG");
    assert.match(t.error!.message, /KEY/);
    assert.equal(vendor.hits.length, 0);
  });
});

describe("取消", () => {
  it("running：调用远端取消，remoteCancelled=true，停止轮询", async () => {
    const { ex } = await mk([pollCap()]);
    const { taskId } = await ex.submit("img.async", { prompt: "x", finishAfter: 1000 });
    const running = await waitFor(async () => {
      const t = await ex.get(taskId);
      return t?.status === "running" ? t : undefined;
    });
    const t = (await ex.cancel(taskId))!;
    assert.equal(t.status, "cancelled");
    assert.equal(t.remoteCancelled, true);
    assert.equal(vendor.count(`/jobs/${running.remoteId}`, "DELETE"), 1);
    const polls = vendor.count(`/jobs/${running.remoteId}`, "GET");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(vendor.count(`/jobs/${running.remoteId}`, "GET"), polls); // 不再轮询
  });

  it("pending（被并发上限挡在队列里）：直接取消，不发请求", async () => {
    const { ex } = await mk([pollCap({ id: "limited", policy: { concurrency: 1 } })]);
    const a = (await ex.submit("limited", { prompt: "a", finishAfter: 3 })).taskId;
    const b = (await ex.submit("limited", { prompt: "b", finishAfter: 0 })).taskId;
    assert.equal((await ex.get(b))!.status, "pending");
    const t = (await ex.cancel(b))!;
    assert.equal(t.status, "cancelled");
    assert.equal((await ex.wait(a, { timeoutMs: 5000 }))!.status, "succeeded");
    assert.equal(vendor.count("/jobs", "POST"), 1); // b 从未发出
  });

  it("终态任务取消是空操作", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    const { taskId } = await ex.submit("img.sync", { prompt: "a" });
    await ex.wait(taskId, { timeoutMs: 3000 });
    assert.equal((await ex.cancel(taskId))!.status, "succeeded");
  });
});

describe("并发 / 去重 / 列表 / 保留", () => {
  it("能力并发上限：同时在途不超过 1", async () => {
    const { ex } = await mk([pollCap({ id: "one", policy: { concurrency: 1 } })]);
    const ids = await Promise.all([1, 2, 3].map((n) => ex.submit("one", { prompt: String(n), finishAfter: 1 }).then((r) => r.taskId)));
    let maxInflight = 0;
    ex.on("update", async () => {
      const { items } = await ex.list({ status: ["running"] });
      maxInflight = Math.max(maxInflight, items.length);
    });
    for (const id of ids) assert.equal((await ex.wait(id, { timeoutMs: 8000 }))!.status, "succeeded");
    assert.ok(maxInflight <= 1, `maxInflight=${maxInflight}`);
  });

  it("clientRequestId 重复提交返回同一任务", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    const a = await ex.submit("img.sync", { prompt: "a" }, { clientRequestId: "req-1" });
    const b = await ex.submit("img.sync", { prompt: "a" }, { clientRequestId: "req-1" });
    assert.equal(a.taskId, b.taskId);
    await ex.wait(a.taskId, { timeoutMs: 3000 });
    assert.equal(vendor.count("/sync"), 1);
  });

  it("list 分页（最新在前）", async () => {
    const { ex } = await mk([syncCap()], { secrets });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await ex.submit("img.sync", { prompt: `p${i}` })).taskId);
      await new Promise((r) => setTimeout(r, 2));
    }
    const p1 = await ex.list({ limit: 2 });
    assert.deepEqual(p1.items.map((t) => t.id), [ids[4], ids[3]]);
    const p2 = await ex.list({ limit: 2, cursor: p1.nextCursor });
    assert.deepEqual(p2.items.map((t) => t.id), [ids[2], ids[1]]);
    const p3 = await ex.list({ limit: 2, cursor: p2.nextCursor });
    assert.deepEqual(p3.items.map((t) => t.id), [ids[0]]);
    assert.equal(p3.nextCursor, undefined);
  });

  it("同 id 同版本不同内容 → 拒绝；换版本可以", async () => {
    const { ex } = await mk([syncCap()]);
    const changed = syncCap();
    changed.policy = { submitTimeoutMs: 1234 };
    assert.throws(() => ex.register(changed), /bump the version/);
    ex.register({ ...changed, version: "2" });
  });

  it("在途任务使用提交时的 Schema 快照，不受后续改版影响", async () => {
    const { ex } = await mk([pollCap({ id: "ver" })]);
    const { taskId } = await ex.submit("ver", { prompt: "x", finishAfter: 3 });
    ex.register(pollCap({ id: "ver", version: "2", completion: { ...pollCap().completion, status: { path: "$.nonexistent", map: { A: "running" } } } }));
    const t = (await ex.wait(taskId, { timeoutMs: 5000 }))!;
    assert.equal(t.status, "succeeded");
    assert.equal(t.capabilityVersion, "1");
  });
});

describe("密钥不落库", () => {
  it("任务记录（含 debug 快照）里没有密钥明文", async () => {
    const leaky: CapabilityDef = { ...syncCap(), id: "leaky", http: { submit: { ...syncCap().http!.submit, url: `${vendor.base}/sync` } } };
    // 让上游把密钥回显到响应里，验证 debug 脱敏
    leaky.http!.submit.body = { prompt: "{{input.prompt}}", token: "{{secret.KEY}}" };
    const { ex, store } = await mk([leaky], { secrets });
    const { taskId } = await ex.submit("leaky", { prompt: "a" });
    await ex.wait(taskId, { timeoutMs: 3000 });
    const dump = JSON.stringify(store.get(taskId));
    assert.ok(!dump.includes("fake-secret-for-tests-001"), dump);
    assert.ok(dump.includes("***")); // 响应里回显的密钥被打码
  });
});

describe("崩溃恢复", () => {
  it("running 任务重启后恢复轮询并完成", async () => {
    const db = tmpDb();
    try {
      const s1 = new SqliteStore(db.path);
      const { ex: ex1 } = await makeExec([pollCap({ id: "rec" })], { store: s1 });
      const { taskId } = await ex1.submit("rec", { prompt: "x", finishAfter: 2 });
      await waitFor(async () => (await ex1.get(taskId))?.status === "running");
      ex1.stop(); // “崩溃”：不改状态
      s1.close();

      const s2 = new SqliteStore(db.path);
      const { ex: ex2 } = await makeExec([pollCap({ id: "rec" })], { store: s2 });
      running.push(ex2);
      const t = (await ex2.wait(taskId, { timeoutMs: 5000 }))!;
      assert.equal(t.status, "succeeded");
      assert.equal(vendor.count("/jobs", "POST"), 1); // 没有重复提交
      s2.close();
    } finally {
      db.cleanup();
    }
  });

  it("提交中途崩溃：非幂等 → unknown 且不重发", async () => {
    const db = tmpDb();
    try {
      const cap = raw("/hang", { submitTimeoutMs: 60000 });
      const s1 = new SqliteStore(db.path);
      const { ex: ex1 } = await makeExec([cap], { store: s1 });
      const { taskId } = await ex1.submit(cap.id, { x: 1 });
      await waitFor(() => vendor.count("/hang") === 1);
      ex1.stop();
      s1.close();

      const s2 = new SqliteStore(db.path);
      const { ex: ex2 } = await makeExec([cap], { store: s2 });
      running.push(ex2);
      const t = (await ex2.get(taskId))!;
      assert.equal(t.status, "unknown");
      assert.equal(t.error!.code, "OUTCOME_UNKNOWN");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(vendor.count("/hang"), 1);
      s2.close();
    } finally {
      db.cleanup();
    }
  });

  it("提交中途崩溃：幂等 → 用同一 taskId 重发", async () => {
    const db = tmpDb();
    try {
      const hang = raw("/hang", { idempotent: true, idempotencyKeyHeader: "Idempotency-Key", submitTimeoutMs: 60000 });
      const s1 = new SqliteStore(db.path);
      const { ex: ex1 } = await makeExec([hang], { store: s1 });
      const { taskId } = await ex1.submit(hang.id, { x: 1 });
      await waitFor(() => vendor.count("/hang") === 1);
      ex1.stop();
      s1.close();

      const s2 = new SqliteStore(db.path);
      const { ex: ex2 } = await makeExec([hang], { store: s2 });
      running.push(ex2);
      await waitFor(() => vendor.count("/hang") === 2);
      assert.equal(vendor.hits[1]!.headers["idempotency-key"], taskId);
      assert.equal((await ex2.get(taskId))!.status, "pending");
      s2.close();
    } finally {
      db.cleanup();
    }
  });

  it("pending（尚未开始）任务重启后正常执行", async () => {
    const db = tmpDb();
    try {
      const cap = pollCap({ id: "queued", policy: { concurrency: 1 } });
      const s1 = new SqliteStore(db.path);
      const { ex: ex1 } = await makeExec([cap], { store: s1 });
      const { taskId: a } = await ex1.submit("queued", { prompt: "a", finishAfter: 1000 });
      await waitFor(async () => (await ex1.get(a))?.status === "running");
      const { taskId: b } = await ex1.submit("queued", { prompt: "b", finishAfter: 0 });
      assert.equal((await ex1.get(b))!.status, "pending");
      ex1.stop();
      s1.close();

      const s2 = new SqliteStore(db.path);
      const { ex: ex2 } = await makeExec([cap], { store: s2 });
      running.push(ex2);
      // a 恢复为 running 占着唯一槽位；取消它后 b 才会跑完
      assert.equal((await ex2.get(a))!.status, "running");
      await ex2.cancel(a);
      assert.equal((await ex2.wait(b, { timeoutMs: 5000 }))!.status, "succeeded");
      s2.close();
    } finally {
      db.cleanup();
    }
  });
});

describe("SqliteStore 单进程锁", () => {
  it("同一文件不能被同进程重复打开；关闭后可再开；陈旧锁自动清理", async () => {
    const db = tmpDb();
    try {
      const a = new SqliteStore(db.path);
      assert.throws(() => new SqliteStore(db.path), /already open/);
      a.close();
      const b = new SqliteStore(db.path);
      b.close();
      // 伪造一个不存在进程的陈旧锁
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${db.path}.lock`, "999999999");
      const c = new SqliteStore(db.path);
      c.close();
    } finally {
      db.cleanup();
    }
  });
});
