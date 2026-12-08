import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createExecutor, MemoryStore, type CapabilityDef, type Driver } from "../src/core.js";

function makeCap(id: string, policy: CapabilityDef["policy"]): CapabilityDef {
  return {
    id,
    input: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string" } },
    },
    execution: { driver: "x-pace-test" },
    completion: { mode: "sync", result: "$.out" },
    policy,
  };
}

function makeMockDriver(submit: Driver["submit"]): Driver {
  return {
    name: "x-pace-test",
    validate: () => [],
    templates: () => [],
    supportsCancel: () => false,
    submit,
  };
}

describe("Policy.minSubmitIntervalMs 与提交限流桶", () => {
  it("多个能力共享 submitRateLimitKey 时，并发提交严格按 minSubmitIntervalMs 错峰放行", async () => {
    const submitTimes: Array<{ cap: string; at: number }> = [];
    const driver = makeMockDriver(async (_exec, ctx) => {
      submitTimes.push({ cap: ctx.capabilityId, at: Date.now() });
      return { kind: "accepted", reply: { status: 200, json: { out: ctx.capabilityId }, text: "" } };
    });

    const exec = await createExecutor(
      { store: new MemoryStore(), drivers: [driver] },
      [
        makeCap("demo.a", { minSubmitIntervalMs: 80, submitRateLimitKey: "shared-upstream" }),
        makeCap("demo.b", { minSubmitIntervalMs: 80, submitRateLimitKey: "shared-upstream" }),
      ],
    );

    const [t1, t2, t3] = await Promise.all([
      exec.submit("demo.a", { text: "1" }),
      exec.submit("demo.b", { text: "2" }),
      exec.submit("demo.a", { text: "3" }),
    ]);
    await Promise.all([exec.wait(t1.taskId), exec.wait(t2.taskId), exec.wait(t3.taskId)]);
    exec.stop();

    assert.equal(submitTimes.length, 3);
    const gap1 = submitTimes[1]!.at - submitTimes[0]!.at;
    const gap2 = submitTimes[2]!.at - submitTimes[1]!.at;
    assert.ok(gap1 >= 65, `expected gap1 >= 65ms, got ${gap1}ms`);
    assert.ok(gap2 >= 65, `expected gap2 >= 65ms, got ${gap2}ms`);
  });

  it("ExecutorOptions.submitRateLimitKey 支持按租户 scope 隔离互不阻塞", async () => {
    const submitTimes: Record<string, number[]> = {};
    const driver = makeMockDriver(async (_exec, ctx) => {
      const tenant = String(ctx.scope?.tenantId ?? "default");
      (submitTimes[tenant] ??= []).push(Date.now());
      return { kind: "accepted", reply: { status: 200, json: { out: tenant }, text: "" } };
    });

    const exec = await createExecutor(
      {
        store: new MemoryStore(),
        drivers: [driver],
        submitRateLimitKey: (ctx) => `${ctx.policyKey ?? ctx.capabilityId}:${ctx.scope?.tenantId ?? "default"}`,
      },
      [makeCap("demo.a", { minSubmitIntervalMs: 120, submitRateLimitKey: "shared-upstream" })],
    );

    const [a1, b1, a2] = await Promise.all([
      exec.submit("demo.a", { text: "a1" }, { scope: { tenantId: "tenant-a" } }),
      exec.submit("demo.a", { text: "b1" }, { scope: { tenantId: "tenant-b" } }),
      exec.submit("demo.a", { text: "a2" }, { scope: { tenantId: "tenant-a" } }),
    ]);
    await Promise.all([exec.wait(a1.taskId), exec.wait(b1.taskId), exec.wait(a2.taskId)]);
    exec.stop();

    // tenant-a 与 tenant-b 互不阻塞，首次提交几乎同时发出
    assert.ok(
      Math.abs(submitTimes["tenant-a"]![0]! - submitTimes["tenant-b"]![0]!) < 60,
      "different tenants should not block each other",
    );
    // 同一租户的两次提交仍间隔 >= minSubmitIntervalMs
    const sameTenantGap = submitTimes["tenant-a"]![1]! - submitTimes["tenant-a"]![0]!;
    assert.ok(sameTenantGap >= 100, `expected sameTenantGap >= 100ms, got ${sameTenantGap}ms`);
  });

  it("等待节流时间片期间取消任务可立即中止，不阻塞其他任务", async () => {
    const driver = makeMockDriver(async (_exec, ctx) => {
      return { kind: "accepted", reply: { status: 200, json: { out: ctx.capabilityId }, text: "" } };
    });

    const exec = await createExecutor(
      { store: new MemoryStore(), drivers: [driver] },
      [makeCap("demo.slow-pace", { minSubmitIntervalMs: 3000 })],
    );

    const t1 = await exec.submit("demo.slow-pace", { text: "first" });
    const t2 = await exec.submit("demo.slow-pace", { text: "second" });
    await exec.wait(t1.taskId);

    const tCancel = Date.now();
    await exec.cancel(t2.taskId);
    const done2 = await exec.wait(t2.taskId);
    const cancelMs = Date.now() - tCancel;
    exec.stop();

    assert.equal(done2?.status, "cancelled");
    assert.ok(cancelMs < 500, `expected fast cancel, got ${cancelMs}ms`);
  });

  it("上游返回 429 retryAfterMs 时，同桶等待中的并发任务自动顺延至冷却结束", async () => {
    let calls = 0;
    const submitTimes: Array<{ text: string; at: number; attempt: number }> = [];
    const driver = makeMockDriver(async (_exec, ctx) => {
      calls += 1;
      const text = ctx.taskId;
      const at = Date.now();
      submitTimes.push({ text, at, attempt: calls });
      if (calls === 1) {
        return {
          kind: "rejected",
          retry: true,
          retryAfterMs: 140,
          error: { code: "RATE_LIMIT", message: "429 too fast", retryable: true, acceptedByUpstream: false },
        };
      }
      return { kind: "accepted", reply: { status: 200, json: { out: text }, text: "" } };
    });

    const exec = await createExecutor(
      { store: new MemoryStore(), drivers: [driver] },
      [
        makeCap("demo.a", {
          minSubmitIntervalMs: 40,
          submitRateLimitKey: "shared-upstream",
          maxSubmitAttempts: 3,
          retryBaseMs: 20,
        }),
      ],
    );

    const [t1, t2] = await Promise.all([
      exec.submit("demo.a", { text: "first" }),
      exec.submit("demo.a", { text: "second" }),
    ]);
    const [r1, r2] = await Promise.all([exec.wait(t1.taskId), exec.wait(t2.taskId)]);
    exec.stop();

    assert.equal(r1?.status, "succeeded");
    assert.equal(r2?.status, "succeeded");
    assert.equal(submitTimes.length, 3);
    // 第一次在 t0 被 429 (retryAfterMs=140) 拒绝后，原本排在 t0+40 的 second 也应顺延到 >= t0+125
    const secondGap = submitTimes[1]!.at - submitTimes[0]!.at;
    assert.ok(secondGap >= 120, `expected second submit to respect 429 cooldown (>= 120ms), got ${secondGap}ms`);
  });
});
