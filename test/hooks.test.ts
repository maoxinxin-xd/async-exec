import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  composeExecutorHooks,
  createExecutor,
  defineCapability,
  MemoryStore,
  SubmitRejectedError,
  type AfterTerminalContext,
  type AttemptResultContext,
  type HttpHookContext,
} from "../src/core.js";

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const pollCap = defineCapability({
  id: "image.official-gen",
  version: "1",
  config: {
    BASE_URL: { type: "string", default: "https://official.example.com/v1" },
  },
  secrets: {
    API_KEY: {},
  },
  input: {
    type: "object",
    required: ["prompt"],
    properties: { prompt: { type: "string" } },
  },
  http: {
    submit: {
      method: "POST",
      url: "{{config.BASE_URL}}/images/generations",
      headers: { "x-official-key": "{{secret.API_KEY}}" },
      body: { model: "official-model-v1", prompt: "{{input.prompt}}" },
    },
    poll: {
      method: "GET",
      url: "{{config.BASE_URL}}/images/jobs/{{remoteId}}",
      headers: { "x-official-key": "{{secret.API_KEY}}" },
      intervalMs: 10,
      backoff: 1,
      maxIntervalMs: 10,
    },
    cancel: {
      method: "POST",
      url: "{{config.BASE_URL}}/images/jobs/{{remoteId}}/cancel",
      headers: { "x-official-key": "{{secret.API_KEY}}" },
    },
  },
  completion: {
    mode: "poll",
    remoteId: "$.id",
    status: { path: "$.status", map: { running: "running", done: "succeeded" } },
    result: "$.url",
  },
});

describe("async-exec 扩展钩子：HTTP 传输改写 + 上下文 fetch + ExecutorHooks", () => {
  it("transformRequest / transformResponse / 上下文 fetch 实现透明渠道适配（模型映射 + Auth 转换 + 信封解包 + 粘性路由）", async () => {
    const seenFetchCtx: Array<{ phase: string; cap: string; ch?: string; url: string; auth: string | null; oldKey: string | null; body?: unknown }> = [];

    const ex = await createExecutor(
      {
        store: new MemoryStore(),
        mode: "stateless",
        secrets: () => "sk-relay-secret",
        hooks: [
          {
            // 钩子 1：动态选定渠道并锁定到 scope
            beforeSubmit(ctx) {
              assert.equal(ctx.capabilityId, "image.official-gen");
              assert.equal(ctx.immediate, true);
              return { scopePatch: { channelId: "ch_relay_1", egress: "hk-proxy" } };
            },
          },
        ],
        transformRequest(req, ctx) {
          if (ctx.scope?.channelId !== "ch_relay_1") return req;
          const headers = { ...req.headers };
          const key = headers["x-official-key"];
          delete headers["x-official-key"];
          if (key) headers["Authorization"] = `Bearer ${key}`;
          const nextUrl = req.url.replace("https://official.example.com/v1", "https://relay.example.com/v1");
          let nextBody = req.body;
          if (ctx.phase === "submit" && req.body) {
            const parsed = JSON.parse(req.body) as Record<string, unknown>;
            if (parsed.model === "official-model-v1") parsed.model = "relay-mapped-model";
            nextBody = JSON.stringify(parsed);
          }
          return { ...req, url: nextUrl, headers, body: nextBody };
        },
        transformResponse(res, ctx) {
          // 中转站外层包了 { code: 0, envelope: <官方结构> }
          if (ctx.scope?.channelId === "ch_relay_1" && res.json && typeof res.json === "object" && "envelope" in res.json) {
            const inner = (res.json as { envelope: unknown }).envelope;
            return { ...res, json: inner, text: JSON.stringify(inner) };
          }
          return res;
        },
        resolveFetch: (ctx: HttpHookContext) => async (input, init) => {
          const url = String(input);
          const h = new Headers(init?.headers);
          seenFetchCtx.push({
            phase: ctx.phase,
            cap: ctx.capabilityId,
            ch: ctx.scope?.channelId,
            url,
            auth: h.get("authorization"),
            oldKey: h.get("x-official-key"),
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          if (url.endsWith("/images/generations")) {
            return jsonRes(200, { code: 0, envelope: { id: "relay_job_9" } });
          }
          return jsonRes(200, { code: 0, envelope: { status: "done", url: "https://cdn.example.com/ok.png" } });
        },
      },
      [pollCap],
    );

    const submitted = await ex.submitNow("image.official-gen", { prompt: "a cat" }, { scope: { tenantId: "t_1" } });
    assert.equal(submitted.status, "running");
    assert.deepEqual(submitted.scope, { tenantId: "t_1", channelId: "ch_relay_1", egress: "hk-proxy" });

    const done = await ex.pollOnce(submitted.id, { force: true });
    assert.equal(done?.status, "succeeded");
    assert.equal(done?.result, "https://cdn.example.com/ok.png");

    // submit 与 poll 均透明走中转站且完成 Auth 转换、model 映射、粘性锁定
    assert.equal(seenFetchCtx.length, 2);
    assert.equal(seenFetchCtx[0]?.phase, "submit");
    assert.equal(seenFetchCtx[0]?.cap, "image.official-gen");
    assert.equal(seenFetchCtx[0]?.ch, "ch_relay_1");
    assert.equal(seenFetchCtx[0]?.url, "https://relay.example.com/v1/images/generations");
    assert.equal(seenFetchCtx[0]?.auth, "Bearer sk-relay-secret");
    assert.equal(seenFetchCtx[0]?.oldKey, null);
    assert.deepEqual(seenFetchCtx[0]?.body, { model: "relay-mapped-model", prompt: "a cat" });

    assert.equal(seenFetchCtx[1]?.phase, "poll");
    assert.equal(seenFetchCtx[1]?.ch, "ch_relay_1");
    assert.equal(seenFetchCtx[1]?.url, "https://relay.example.com/v1/images/jobs/relay_job_9");
    assert.equal(seenFetchCtx[1]?.auth, "Bearer sk-relay-secret");
  });

  it("validateUrl 在 transformRequest 之后执行：改写出的私网 URL 仍被 SSRF 防护拦截", async () => {
    let fetchCalls = 0;
    const ex = await createExecutor(
      {
        store: new MemoryStore(),
        mode: "stateless",
        secrets: () => "sk-test",
        transformRequest: (req) => ({ ...req, url: "http://127.0.0.1:8080/internal" }),
        validateUrl: (url, ctx) => {
          assert.equal(ctx.capabilityId, "image.official-gen");
          if (url.hostname === "127.0.0.1") throw new Error("loopback blocked");
        },
        fetch: async () => {
          fetchCalls += 1;
          return jsonRes(200, { id: "should-not-run" });
        },
      },
      [pollCap],
    );

    const task = await ex.submitNow("image.official-gen", { prompt: "test" });
    assert.equal(task.status, "failed");
    assert.equal(task.error?.code, "CONFIG");
    assert.match(task.error?.message ?? "", /loopback blocked/);
    assert.equal(fetchCalls, 0);
  });

  it("ExecutorHooks 完整生命周期：beforeSubmit 拒绝与幂等不重扣 + onAttemptResult + afterTerminal（含异常隔离）", async () => {
    let beforeCalls = 0;
    const attempts: AttemptResultContext[] = [];
    const terminals: AfterTerminalContext[] = [];
    let shouldReject = true;

    const hookA = composeExecutorHooks(
      {
        beforeSubmit(ctx) {
          beforeCalls += 1;
          if (shouldReject) {
            return {
              reject: {
                code: "RATE_LIMIT",
                message: "tenant rpm exceeded",
                httpStatus: 429,
                retryAfterMs: 3000,
              },
            };
          }
          return { scopePatch: { channelId: "ch_1" } };
        },
      },
      {
        onAttemptResult(ctx) {
          attempts.push(ctx);
        },
        afterTerminal(ctx) {
          terminals.push(ctx);
          throw new Error("downstream webhook failed — must not break executor");
        },
      },
    );

    const store = new MemoryStore();
    let httpStep = 0;
    const ex = await createExecutor(
      {
        store,
        mode: "stateless",
        secrets: () => "sk-1",
        hooks: hookA,
        fetch: async (input) => {
          const url = String(input);
          httpStep += 1;
          if (url.endsWith("/images/generations")) {
            if (httpStep === 1) return jsonRes(429, { error: "slow down" }, { "retry-after": "2" });
            return jsonRes(200, { id: "rm_ok" });
          }
          return jsonRes(200, { status: "done", url: "https://cdn.example.com/final.png" });
        },
      },
      [pollCap],
    );

    // 1) beforeSubmit 拒绝：抛 SubmitRejectedError，零落库、零上游请求
    await assert.rejects(
      () => ex.submitNow("image.official-gen", { prompt: "blocked" }, { clientRequestId: "req-1" }),
      (err: unknown) =>
        err instanceof SubmitRejectedError &&
        err.code === "RATE_LIMIT" &&
        err.httpStatus === 429 &&
        err.retryAfterMs === 3000,
    );
    assert.equal((await ex.list()).items.length, 0);
    assert.equal(httpStep, 0);

    // 2) 放行提交（首次 429 重试后成功），再以同 clientRequestId 重提不重复触发 beforeSubmit
    shouldReject = false;
    const t1 = await ex.submitNow("image.official-gen", { prompt: "ok" }, { clientRequestId: "req-ok" });
    assert.equal(t1.status, "running");
    assert.equal(beforeCalls, 2);

    const t1Dup = await ex.submitNow("image.official-gen", { prompt: "ok" }, { clientRequestId: "req-ok" });
    assert.equal(t1Dup.id, t1.id);
    assert.equal(beforeCalls, 2); // 幂等命中绝不重复触发 beforeSubmit

    // 3) 轮询到达终态，触发 onAttemptResult(poll) 和 afterTerminal(finish)（即使 hook 抛错也不影响任务状态）
    const done = await ex.pollOnce(t1.id, { force: true });
    assert.equal(done?.status, "succeeded");
    assert.equal(attempts.some((a) => a.phase === "submit" && a.httpStatus === 429 && a.retryAfterMs === 2000), true);
    assert.equal(attempts.some((a) => a.phase === "submit" && a.outcome === "accepted"), true);
    assert.equal(attempts.some((a) => a.phase === "poll" && a.outcome === "reply"), true);
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0]?.reason, "finish");
    assert.equal(terminals[0]?.task.status, "succeeded");

    // 4) 入参校验失败触发 afterTerminal(validation_failed)
    const bad = await ex.submitNow("image.official-gen", {});
    assert.equal(bad.status, "failed");
    assert.equal(terminals.length, 2);
    assert.equal(terminals[1]?.reason, "validation_failed");
  });
});
