import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createExecutor, defineCapability, MemoryStore, type CapabilityDef, type ExecutorOptions, type ResolveContext, type TaskScope } from "../src/core.js";
import { SqliteStore } from "../src/sqlite.js";

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const pollCap = (overrides: Partial<CapabilityDef> = {}): CapabilityDef =>
  defineCapability({
    id: "test.byok",
    version: "1",
    config: {
      BASE_URL: { type: "string", pattern: "^https://", description: "上游根地址" },
    },
    secrets: {
      API_KEY: { description: "租户密钥" },
    },
    input: {
      type: "object",
      required: ["prompt"],
      properties: { prompt: { type: "string" } },
    },
    http: {
      submit: {
        method: "POST",
        url: "{{config.BASE_URL}}/jobs",
        headers: { Authorization: "Bearer {{secret.API_KEY}}" },
        body: { prompt: "{{input.prompt}}" },
      },
      poll: {
        method: "GET",
        url: "{{config.BASE_URL}}/jobs/{{remoteId}}",
        headers: { Authorization: "Bearer {{secret.API_KEY}}" },
        intervalMs: 10,
        backoff: 1,
        maxIntervalMs: 10,
      },
      cancel: {
        method: "DELETE",
        url: "{{config.BASE_URL}}/jobs/{{remoteId}}",
        headers: { Authorization: "Bearer {{secret.API_KEY}}" },
      },
    },
    completion: {
      mode: "poll",
      remoteId: "$.id",
      status: { path: "$.status", map: { running: "running", done: "succeeded", fail: "failed" } },
      result: "$.output",
    },
    ...overrides,
  });

describe("TaskScope / 动态 configProvider & SecretProvider / 并发分组 / SSRF 校验", () => {
  it("按任务 scope 动态解析 BASE_URL 与 API_KEY（支持重启后恢复轮询 + 产物钩子透传 + 密钥脱敏）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "async-exec-scope-"));
    const dbPath = join(dir, "tasks.db");
    const calls: Array<{ url: string; auth: string | null; method: string }> = [];
    const hookScopes: Array<TaskScope | undefined> = [];
    const resolvePhases: Array<ResolveContext["phase"]> = [];

    const channels: Record<string, { baseUrl: string; apiKey: string }> = {
      "ch-a": { baseUrl: "https://vendor-a.example.com", apiKey: "sk-secret-alpha-999" },
      "ch-b": { baseUrl: "https://vendor-b.example.com", apiKey: "sk-secret-beta-888" },
    };

    let pollCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("authorization"), method: init?.method ?? "GET" });
      if (url.endsWith("/jobs")) return jsonRes(200, { id: "job-77" });
      pollCount++;
      if (pollCount === 1) return jsonRes(200, { status: "running" });
      return jsonRes(200, { status: "done", output: { text: "echo sk-secret-alpha-999 ok" } });
    };

    const makeOpts = (store: SqliteStore): ExecutorOptions => ({
      store,
      fetch: mockFetch,
      configProvider: async (name: string, ctx: ResolveContext) => {
        resolvePhases.push(ctx.phase);
        if (name === "BASE_URL") return channels[ctx.scope?.channelId ?? ""]?.baseUrl;
        return undefined;
      },
      secrets: async (name: string, ctx?: ResolveContext) => {
        if (name === "API_KEY") return channels[ctx?.scope?.channelId ?? ""]?.apiKey;
        return undefined;
      },
      artifacts: {
        resolveInput: (input, ctx) => {
          hookScopes.push(ctx.scope);
          return input;
        },
        materializeOutput: (result, ctx) => {
          hookScopes.push(ctx.scope);
          return result;
        },
      },
    });

    try {
      // 第一轮启动：未配置静态 BASE_URL 也能成功注册（有 configProvider），提交后立刻停机模拟重启
      const store1 = new SqliteStore(dbPath);
      const ex1 = await createExecutor(makeOpts(store1), [pollCap()]);
      const { taskId } = await ex1.submit("test.byok", { prompt: "hi" }, { scope: { tenantId: "u1", channelId: "ch-a" } });

      // 等待 submit 完成并进入 running
      for (let i = 0; i < 50; i++) {
        const cur = await ex1.get(taskId);
        if (cur?.status === "running") break;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal((await ex1.get(taskId))?.status, "running");
      assert.deepEqual((await ex1.get(taskId))?.scope, { tenantId: "u1", channelId: "ch-a" });
      ex1.stop();
      store1.close();

      // 第二轮重启恢复：自动带回 scope，用 ch-a 的 baseUrl 和 apiKey 继续轮询并完成
      const store2 = new SqliteStore(dbPath);
      const ex2 = await createExecutor(makeOpts(store2), [pollCap()]);
      const done = await ex2.wait(taskId, { timeoutMs: 3000 });
      assert.equal(done?.status, "succeeded");
      assert.deepEqual(done?.scope, { tenantId: "u1", channelId: "ch-a" });
      // 动态密钥被自动打码
      assert.ok(!JSON.stringify(done?.result).includes("sk-secret-alpha-999"));
      assert.ok(calls.some((c) => c.method === "POST" && c.url === "https://vendor-a.example.com/jobs" && c.auth === "Bearer sk-secret-alpha-999"));
      assert.ok(calls.some((c) => c.method === "GET" && c.url === "https://vendor-a.example.com/jobs/job-77" && c.auth === "Bearer sk-secret-alpha-999"));
      assert.ok(hookScopes.every((s) => s?.tenantId === "u1" && s?.channelId === "ch-a"));
      assert.ok(resolvePhases.includes("submit") && resolvePhases.includes("poll") && resolvePhases.includes("artifact"));

      // list({ scope }) 精确过滤
      const listed = await ex2.list({ scope: { tenantId: "u1" } });
      assert.equal(listed.items.length, 1);
      assert.equal((await ex2.list({ scope: { tenantId: "u2" } })).items.length, 0);

      ex2.stop();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("动态 configProvider 返回非法值（不满足 pattern）直接判 CONFIG 失败，不重试、不进 unknown", async () => {
    let fetched = 0;
    const ex = await createExecutor(
      {
        store: new MemoryStore(),
        fetch: async () => {
          fetched++;
          return jsonRes(200, { id: "never" });
        },
        configProvider: () => "http://insecure.example.com",
        secrets: () => "sk-12345678",
      },
      [pollCap()],
    );
    const { taskId } = await ex.submit("test.byok", { prompt: "hi" }, { scope: { channelId: "bad" } });
    const done = await ex.wait(taskId, { timeoutMs: 2000 });
    assert.equal(done?.status, "failed");
    assert.equal(done?.error?.code, "CONFIG");
    assert.equal(done?.error?.acceptedByUpstream, false);
    assert.equal(fetched, 0);
    ex.stop();
  });

  it("validateUrl 拦截 SSRF（私网/回环地址）：直接返回 fatal CONFIG，不发 fetch，不进 unknown", async () => {
    let fetched = 0;
    const seenScopes: Array<TaskScope | undefined> = [];
    const ex = await createExecutor(
      {
        store: new MemoryStore(),
        fetch: async () => {
          fetched++;
          return jsonRes(200, { id: "never" });
        },
        configProvider: (_name, ctx) => (ctx.scope?.channelId === "ssrf" ? "https://127.0.0.1:8080" : "https://safe.example.com"),
        secrets: () => "sk-secret-0000",
        validateUrl: (url, ctx) => {
          seenScopes.push(ctx.scope);
          if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
            throw new Error(`private host ${url.hostname} is forbidden`);
          }
        },
      },
      [pollCap()],
    );
    const { taskId } = await ex.submit("test.byok", { prompt: "hi" }, { scope: { tenantId: "t1", channelId: "ssrf" } });
    const done = await ex.wait(taskId, { timeoutMs: 2000 });
    assert.equal(done?.status, "failed");
    assert.equal(done?.error?.code, "CONFIG");
    assert.equal(done?.error?.acceptedByUpstream, false);
    assert.match(done?.error?.message ?? "", /URL blocked by validateUrl/);
    assert.equal(fetched, 0);
    assert.deepEqual(seenScopes[0], { tenantId: "t1", channelId: "ssrf" });
    ex.stop();
  });

  it("concurrencyKey 按渠道隔离并发槽位：渠道 A 占满并发不阻塞渠道 B", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const order: string[] = [];

    const syncCap = defineCapability({
      id: "test.sync",
      version: "1",
      input: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
      policy: { concurrency: 1 },
      http: {
        submit: { method: "POST", url: "https://api.example.com/run", body: { tag: "{{input.tag}}" } },
      },
      completion: { mode: "sync", result: "$.tag" },
    });

    const ex = await createExecutor(
      {
        store: new MemoryStore(),
        concurrencyKey: ({ capabilityId, scope }) => `${capabilityId}:${scope?.channelId ?? "default"}`,
        fetch: async (_u, init) => {
          const { tag } = JSON.parse(String(init?.body)) as { tag: string };
          order.push(`start:${tag}`);
          if (tag === "a1") await gateA;
          order.push(`end:${tag}`);
          return jsonRes(200, { tag });
        },
      },
      [syncCap],
    );

    const a1 = await ex.submit("test.sync", { tag: "a1" }, { scope: { channelId: "ch-a" } });
    const a2 = await ex.submit("test.sync", { tag: "a2" }, { scope: { channelId: "ch-a" } });
    const b1 = await ex.submit("test.sync", { tag: "b1" }, { scope: { channelId: "ch-b" } });

    // b1 应不受 ch-a 的 concurrency=1 阻塞，先完成；a2 仍被阻塞
    const b1Done = await ex.wait(b1.taskId, { timeoutMs: 2000 });
    assert.equal(b1Done?.status, "succeeded");
    assert.ok(!order.includes("start:a2"), "a2 must still wait for a1 in ch-a");

    releaseA();
    const [a1Done, a2Done] = await Promise.all([ex.wait(a1.taskId, { timeoutMs: 2000 }), ex.wait(a2.taskId, { timeoutMs: 2000 })]);
    assert.equal(a1Done?.status, "succeeded");
    assert.equal(a2Done?.status, "succeeded");
    assert.ok(order.indexOf("end:a1") < order.indexOf("start:a2"));
    ex.stop();
  });
});
