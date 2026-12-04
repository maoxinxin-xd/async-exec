import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  composeArtifactHooks,
  createExecutor,
  MemoryStore,
  type ArtifactHookContext,
  type ArtifactHooks,
  type CapabilityDef,
  type Driver,
} from "../src/index.js";

function echoDriver(mode: "sync" | "poll", pollStatuses: string[] = []): Driver {
  let pollIdx = 0;
  return {
    name: "x-pipe-test",
    validate: () => [],
    templates: () => [],
    supportsCancel: () => false,
    pollTiming: () => ({ intervalMs: 20, backoff: 1, maxIntervalMs: 30 }),
    async submit(_exec, ctx) {
      if (mode === "sync") {
        return {
          kind: "accepted",
          reply: {
            status: 200,
            headers: {},
            text: JSON.stringify({ echoed: ctx.template.vars.input }),
            json: { echoed: ctx.template.vars.input },
          },
        };
      }
      return {
        kind: "accepted",
        reply: {
          status: 200,
          headers: {},
          text: JSON.stringify({ jobId: "job-1" }),
          json: { jobId: "job-1" },
        },
      };
    },
    async poll() {
      const state = pollStatuses[Math.min(pollIdx++, pollStatuses.length - 1)] ?? "DONE";
      const body =
        state === "UNKNOWN"
          ? { state, errMsg: "nested step outcome uncertain" }
          : { state, out: { rawUrl: "/files/out.png" } };
      return {
        kind: "reply",
        reply: {
          status: 200,
          headers: {},
          text: JSON.stringify(body),
          json: body,
        },
      };
    },
  };
}

describe("ArtifactHooks 管道与上下文", () => {
  it("支持数组形式按顺序串联 resolveInput / materializeOutput，并传入完整 ctx 且不污染落库 input", async () => {
    const order: string[] = [];
    const seenInputCtx: ArtifactHookContext[] = [];
    const seenOutputCtx: ArtifactHookContext[] = [];

    const p1: ArtifactHooks = {
      resolveInput(input, ctx) {
        order.push("in:1");
        seenInputCtx.push(ctx);
        return { ...input, ref: String(input.ref).replace(/^local:\/\//, "oss://bucket/") };
      },
      materializeOutput(result, ctx) {
        order.push("out:1");
        seenOutputCtx.push(ctx);
        return { ...result, archivedBy: ["p1"] };
      },
    };
    const p2: ArtifactHooks = {
      resolveInput(input, ctx) {
        order.push("in:2");
        seenInputCtx.push(ctx);
        return { ...input, ref: `${ctx.config.BASE_URL}/${input.ref}` };
      },
      materializeOutput(result, ctx) {
        order.push("out:2");
        seenOutputCtx.push(ctx);
        return { ...result, archivedBy: [...result.archivedBy, `p2:${ctx.driver}`] };
      },
    };

    const cap: CapabilityDef = {
      id: "demo.pipe",
      version: "1",
      config: { BASE_URL: { type: "string", default: "https://cdn.example.com" } },
      input: {
        type: "object",
        required: ["ref"],
        properties: { ref: { type: "string", minLength: 1 } },
      },
      scenarios: {
        run: { summary: "测试场景" },
      },
      execution: { driver: "x-pipe-test" },
      completion: { mode: "sync", result: "$" },
    };

    const ex = await createExecutor(
      {
        store: new MemoryStore(),
        drivers: [echoDriver("sync")],
        artifacts: [p1, p2],
      },
      [cap],
    );

    try {
      const { taskId } = await ex.submit("demo.pipe#run", { ref: "local://a.png" });
      const task = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
      assert.equal(task.status, "succeeded");
      assert.deepEqual(order, ["in:1", "in:2", "out:1", "out:2"]);

      // 落库 input 保持原始干净引用
      assert.deepEqual(task.input, { ref: "local://a.png" });
      // 上游收到的是经过两段插件实时转换后的值
      assert.deepEqual((task.result as any).echoed, { ref: "https://cdn.example.com/oss://bucket/a.png" });
      // 输出经过两段 materializeOutput 管道
      assert.deepEqual((task.result as any).archivedBy, ["p1", "p2:x-pipe-test"]);

      // 上下文完整性
      assert.equal(seenInputCtx[0]!.driver, "x-pipe-test");
      assert.equal(seenInputCtx[0]!.scenario, "run");
      assert.equal(seenInputCtx[0]!.config.BASE_URL, "https://cdn.example.com");
      assert.ok(seenInputCtx[0]!.signal instanceof AbortSignal);
      assert.equal(seenOutputCtx[0]!.driver, "x-pipe-test");
      assert.equal(seenOutputCtx[0]!.scenario, "run");
      assert.equal(seenOutputCtx[0]!.config.BASE_URL, "https://cdn.example.com");
    } finally {
      ex.stop();
    }
  });

  it("composeArtifactHooks 跳过 undefined 且不声明的钩子为 undefined", async () => {
    const composed = composeArtifactHooks(undefined, { resolveInput: (x) => ({ ...x, a: 1 }) }, undefined);
    assert.equal(typeof composed.resolveInput, "function");
    assert.equal(composed.materializeOutput, undefined);
    const out = await composed.resolveInput!({ b: 2 }, {
      taskId: "t1",
      capabilityId: "c1",
      driver: "http",
      config: {},
    });
    assert.deepEqual(out, { b: 2, a: 1 });
  });
});

describe("completion.status.map 支持 unknown 终态", () => {
  it("轮询映射为 unknown 时直接进入原生 unknown 终态并应用错误目录注释，可经 resolve 对账结束", async () => {
    const cap: CapabilityDef = {
      id: "demo.poll-unknown",
      version: "1",
      input: { type: "object", properties: {} },
      execution: { driver: "x-pipe-test" },
      completion: {
        mode: "poll",
        remoteId: "$.jobId",
        status: {
          path: "$.state",
          map: {
            RUNNING: "running",
            DONE: "succeeded",
            FAILED: "failed",
            UNKNOWN: "unknown",
          },
        },
        result: "$.out",
        error: "$.errMsg",
      },
      errors: [
        {
          id: "upstream-uncertain",
          match: { json: { path: "$.state", equals: "UNKNOWN" } },
          hint: "上游执行状态不明，请先对账再决定是否重提",
          nextAction: "ask_user",
        },
      ],
    };

    const ex = await createExecutor(
      {
        store: new MemoryStore(),
        drivers: [echoDriver("poll", ["RUNNING", "UNKNOWN"])],
      },
      [cap],
    );

    try {
      const { taskId } = await ex.submit("demo.poll-unknown", {});
      const task = (await ex.wait(taskId, { timeoutMs: 5000 }))!;
      assert.equal(task.status, "unknown");
      assert.equal(task.remoteId, "job-1");
      assert.equal(task.error?.code, "OUTCOME_UNKNOWN");
      assert.equal(task.error?.acceptedByUpstream, "unknown");
      assert.equal(task.error?.rule, "upstream-uncertain");
      assert.equal(task.error?.nextAction, "ask_user");
      assert.match(task.error?.message ?? "", /nested step outcome uncertain/);

      // 人工核实后可经 resolve 结束
      const resolved = await ex.resolve(taskId, { outcome: "failed", note: "已核实未扣费" });
      assert.equal(resolved.status, "failed");
    } finally {
      ex.stop();
    }
  });
});
