import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createExecutor, defineCapability, Executor, MemoryStore, type CapabilityDef } from "../src/core.js";
import { SqliteStore } from "../src/sqlite.js";

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const asyncCap: CapabilityDef = defineCapability({
  id: "stateless.poll",
  version: "1",
  input: { type: "object", required: ["prompt"], properties: { prompt: { type: "string" } } },
  http: {
    submit: { method: "POST", url: "https://api.example.com/jobs", body: { prompt: "{{input.prompt}}" } },
    poll: { method: "GET", url: "https://api.example.com/jobs/{{remoteId}}", intervalMs: 1000, backoff: 1, maxIntervalMs: 1000 },
  },
  completion: {
    mode: "poll",
    remoteId: "$.id",
    status: { path: "$.status", map: { running: "running", done: "succeeded", fail: "failed" } },
    result: "$.result",
  },
});

const syncCap: CapabilityDef = defineCapability({
  id: "stateless.sync",
  version: "1",
  input: { type: "object", required: ["prompt"], properties: { prompt: { type: "string" } } },
  http: {
    submit: { method: "POST", url: "https://api.example.com/sync", body: { prompt: "{{input.prompt}}" } },
  },
  completion: { mode: "sync", result: "$.url" },
});

describe("无状态多实例模式（stateless）：submitNow / pollOnce / sweepDueTasks", () => {
  it("多个 stateless Executor 可共享同一 Store；submitNow + pollOnce 节流 + 并发懒轮询仅查上游一次", async () => {
    let clock = 1_796_192_000_000;
    let submitCalls = 0;
    let pollCalls = 0;
    let materialized = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/jobs")) {
        submitCalls++;
        return jsonRes(200, { id: "rm-101" });
      }
      pollCalls++;
      // 模拟上游稍有延迟，验证多实例并发 pollOnce 不会打双倍请求
      await new Promise((r) => setTimeout(r, 25));
      if (pollCalls === 1) return jsonRes(200, { status: "running" });
      return jsonRes(200, { status: "done", result: { url: "https://tmp.vendor/img.png" } });
    };

    const store = new MemoryStore();
    const makePod = () =>
      createExecutor(
        {
          store,
          mode: "stateless",
          now: () => clock,
          random: () => 0.5, // pollDelay 精确为 1000ms
          fetch: mockFetch,
          artifacts: {
            materializeOutput: (res) => {
              materialized++;
              return { ...(res as Record<string, unknown>), archived: true };
            },
          },
        },
        [asyncCap, syncCap],
      );

    // 3 个无状态实例共享同一个 Store，不抛 StoreInUseError
    const [podA, podB, podC] = await Promise.all([makePod(), makePod(), makePod()]);

    // Pod A 立即提交异步任务 → 拿到 remoteId 立刻返回 running（无后台定时器）
    const submitted = await podA.submitNow("stateless.poll", { prompt: "cat" }, { clientRequestId: "req-1", scope: { tenantId: "t1" } });
    assert.equal(submitted.status, "running");
    assert.equal(submitted.remoteId, "rm-101");
    assert.equal(submitCalls, 1);

    // 重复 clientRequestId 提交到 Pod B → 直接返回已有任务，不重复提交
    const dup = await podB.submitNow("stateless.poll", { prompt: "cat" }, { clientRequestId: "req-1", scope: { tenantId: "t1" } });
    assert.equal(dup.id, submitted.id);
    assert.equal(submitCalls, 1);

    // 未到 nextPollAt（clock 仅推进 500ms < 1000ms）→ 节流生效，不查上游
    clock += 500;
    const throttled = await podB.pollOnce(submitted.id);
    assert.equal(throttled?.status, "running");
    assert.equal(pollCalls, 0);

    // 到达 nextPollAt 后，3 个 Pod 同时收到 GET /tasks/:id → 只有 1 个 Pod 抢到原子租约查上游
    clock += 600;
    const [rA, rB, rC] = await Promise.all([podA.pollOnce(submitted.id), podB.pollOnce(submitted.id), podC.pollOnce(submitted.id)]);
    assert.equal(pollCalls, 1, "concurrent pollOnce across 3 pods must hit upstream exactly once");
    assert.equal(rA?.status, "running");
    assert.equal(rB?.status, "running");
    assert.equal(rC?.status, "running");

    // 再推进 1000ms，Pod C 懒轮询查到终态并自动执行 artifactHooks 转存
    clock += 1000;
    const done = await podC.pollOnce(submitted.id);
    assert.equal(done?.status, "succeeded");
    assert.deepEqual(done?.result, { url: "https://tmp.vendor/img.png", archived: true });
    assert.equal(pollCalls, 2);
    assert.equal(materialized, 1);

    // 已终态再次 pollOnce 不再打上游
    const cached = await podA.pollOnce(submitted.id, { force: true });
    assert.equal(cached?.status, "succeeded");
    assert.equal(pollCalls, 2);

    podA.stop();
    podB.stop();
    podC.stop();
  });

  it("submitNow 执行同步能力直接返回终态，且并发同 clientRequestId 仅提交一次", async () => {
    let calls = 0;
    const store = new MemoryStore();
    const ex = new Executor({
      store,
      mode: "stateless",
      fetch: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return jsonRes(200, { url: "https://cdn.example.com/out.png" });
      },
    });
    ex.register(syncCap); // stateless 模式下无需显式 start() 即可调用

    const [t1, t2] = await Promise.all([
      ex.submitNow("stateless.sync", { prompt: "dog" }, { clientRequestId: "sync-1" }),
      ex.submitNow("stateless.sync", { prompt: "dog" }, { clientRequestId: "sync-1" }),
    ]);
    assert.equal(t1.id, t2.id);
    assert.equal(calls, 1);
    const final = await ex.get(t1.id);
    assert.equal(final?.status, "succeeded");
    assert.equal(final?.result, "https://cdn.example.com/out.png");
  });

  it("sweepDueTasks 兜底推进无人认领的 running 任务、将超时卡死的 submitting 任务安全标为 unknown，并支持共享 SqliteStore(exclusive:false)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "async-exec-stateless-"));
    const dbPath = join(dir, "shared.db");
    let clock = 1_796_192_000_000;

    try {
      const store1 = new SqliteStore({ path: dbPath, exclusive: false });
      const store2 = new SqliteStore({ path: dbPath, exclusive: false });

      const apiPod = await createExecutor(
        {
          store: store1,
          mode: "stateless",
          now: () => clock,
          random: () => 0.5,
          fetch: async (input) => {
            if (String(input).endsWith("/jobs")) return jsonRes(200, { id: "rm-cron" });
            return jsonRes(200, { status: "done", result: { ok: true } });
          },
        },
        [asyncCap],
      );

      const cronPod = await createExecutor(
        {
          store: store2,
          mode: "stateless",
          now: () => clock,
          random: () => 0.5,
          fetch: async () => jsonRes(200, { status: "done", result: { ok: true } }),
        },
        [asyncCap],
      );

      // 1. 提交一个异步任务后客户端“消失”
      const running = await apiPod.submitNow("stateless.poll", { prompt: "video" });
      assert.equal(running.status, "running");

      // 2. 伪造一个提交途中实例崩溃且已超 deadline 的非幂等任务
      const { taskId: stuckId } = await apiPod.submit("stateless.poll", { prompt: "crashed" });
      store1.update(stuckId, { submitting: true, startedAt: clock, deadlineAt: clock + 500 });

      // 推进时间超过 nextPollAt 和 deadlineAt，Cron 兜底巡检
      clock += 2000;
      const report = await cronPod.sweepDueTasks({ limit: 10 });
      assert.equal(report.checked, 1);
      assert.equal(report.polled, 1);
      assert.equal(report.finished.length, 1);
      assert.equal(report.finished[0]?.id, running.id);
      assert.equal(report.finished[0]?.status, "succeeded");
      assert.equal(report.markedUnknown.length, 1);
      assert.equal(report.markedUnknown[0]?.id, stuckId);
      assert.equal(report.markedUnknown[0]?.status, "unknown");

      // 3. unknown 经 resolve(track) 后，下一次 pollOnce 可继续跟踪完成
      const tracked = await apiPod.resolve(stuckId, { outcome: "track", remoteId: "rm-recovered", note: "上游后台确认存在" });
      assert.equal(tracked.status, "running");
      const recoveredDone = await cronPod.pollOnce(stuckId);
      assert.equal(recoveredDone?.status, "succeeded");

      apiPod.stop();
      cronPod.stop();
      store1.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
