import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { CapabilityError, Executor, createExecutor, exportCapability, type CapabilityDef, type ExecutorOptions } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";

let body: unknown = { data: [{ url: "https://cdn.example/a.png" }], usage: { total_tokens: 4096 }, model: "m-1", noise: "x" };
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
let handler: (url: string) => Response = () => json(200, body);
const fakeFetch: typeof fetch = async (url) => handler(String(url));
const live: Executor[] = [];
afterEach(() => {
  while (live.length) live.pop()!.stop();
  handler = () => json(200, body);
  body = { data: [{ url: "https://cdn.example/a.png" }], usage: { total_tokens: 4096 }, model: "m-1", noise: "x" };
});

const cap = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "t",
  input: { type: "object", properties: { a: { type: "string" } } },
  http: { submit: { method: "POST", url: "https://h.example.com/x", body: "{{input}}" } },
  completion: { mode: "sync" },
  ...over,
});
async function run(def: CapabilityDef, params: unknown = {}, opts: Partial<ExecutorOptions> = {}, address = def.id) {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts }, [def]);
  live.push(ex);
  const { taskId } = await ex.submit(address, params);
  return (await ex.wait(taskId, { timeoutMs: 4000 }))!;
}
const errOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof CapabilityError, String(e));
    return (e as Error).message;
  }
  assert.fail("expected CapabilityError");
};
const reg = (d: CapabilityDef) => new Executor({ store: new SqliteStore(":memory:") }).register(d);

describe("结果整形：声明式映射（开发者自己决定结果里要什么字段）", () => {
  it("路径取值 + 常量；响应里的其他字段不进结果", async () => {
    const t = await run(cap({ completion: { mode: "sync", result: { urls: "$.data", tokens: "$.usage.total_tokens", provider: { const: "volc" }, v: { const: 2 } } } }));
    assert.equal(t.status, "succeeded");
    assert.deepEqual(t.result, { urls: [{ url: "https://cdn.example/a.png" }], tokens: 4096, provider: "volc", v: 2 });
  });
  it("路径不存在的字段被省略；全部不存在 → failed(RESULT_INVALID)", async () => {
    const t = await run(cap({ completion: { mode: "sync", result: { ok: "$.model", missing: "$.nope.deep" } } }));
    assert.deepEqual(t.result, { ok: "m-1" });
    body = { other: 1 };
    const bad = await run(cap({ completion: { mode: "sync", result: { a: "$.nope", b: "$.nada" } } }));
    assert.equal(bad.status, "failed");
    assert.equal(bad.error!.code, "RESULT_INVALID");
    assert.match(bad.error!.message, /No result found at any of the completion\.result mapped paths/);
  });
  it("output Schema 校验的是整形之后的结果", async () => {
    const def = (required: string[]) => cap({ output: { type: "object", required }, completion: { mode: "sync", result: { cost: "$.usage.total_tokens" } } });
    assert.equal((await run(def(["cost"]))).status, "succeeded");
    assert.equal((await run(def(["usage"]))).error!.code, "RESULT_INVALID"); // 整形后没有 usage
  });
  it("轮询模式同样支持映射", async () => {
    const poll = cap({
      http: { submit: { method: "POST", url: "https://h.example.com/jobs", body: {} }, poll: { method: "GET", url: "https://h.example.com/jobs/{{remoteId}}", intervalMs: 5, backoff: 1, maxIntervalMs: 5 } },
      completion: { mode: "poll", remoteId: "$.id", status: { path: "$.s", map: { done: "succeeded" } }, result: { url: "$.out.url", seconds: "$.took" } },
    });
    handler = (u) => (u.endsWith("/jobs") ? json(200, { id: "J" }) : json(200, { s: "done", out: { url: "https://cdn.example/z" }, took: 12 }));
    assert.deepEqual((await run(poll)).result, { url: "https://cdn.example/z", seconds: 12 });
  });
  it("注册期：路径必须合法，值只能是路径或 { const }", () => {
    assert.match(errOf(() => reg(cap({ completion: { mode: "sync", result: { a: "data" } } }))), /completion\.result\.a: "data" is not a supported path/);
    assert.match(errOf(() => reg(cap({ completion: { mode: "sync", result: { a: 5 as any } } }))), /completion\.result/);
    assert.match(errOf(() => reg(cap({ completion: { mode: "sync", result: {} } }))), /completion\.result/);
  });
});

describe("结果钩子（最后手段，不可移植）：开发者自己写逻辑，例如自定义计费", () => {
  const hook = (run: (r: any, ctx: any) => unknown, description = "把用量折算成费用写进结果里，供对账用") => cap({ hooks: { result: { description, run } } });
  it("拿到已提取的结果与完整上下文，返回值就是最终结果", async () => {
    const seen: any[] = [];
    const t = await run(
      cap({
        completion: { mode: "sync", result: { images: "$.data", usage: "$.usage" } },
        hooks: { result: { description: "把用量折算成费用写进结果里，供对账用", run: (r, ctx) => { seen.push({ r, ctx }); return { ...r, cost: { yuan: r.usage.total_tokens * 0.00001, unit: "token" } }; } } },
      }),
      { a: "hi" },
    );
    assert.equal(t.status, "succeeded");
    assert.deepEqual((t.result as any).cost, { yuan: 0.04096, unit: "token" });
    assert.deepEqual(seen[0].r.images, [{ url: "https://cdn.example/a.png" }]);
    assert.equal(seen[0].ctx.body.noise, "x"); // 原始响应体也能拿到
    assert.deepEqual(seen[0].ctx.input, { a: "hi" });
    assert.equal(seen[0].ctx.taskId, t.id);
  });
  it("支持异步；场景任务拿到 scenario", async () => {
    let sc: unknown;
    const d = cap({
      input: { type: "object", properties: { a: { type: "string" } } },
      scenarios: { s1: { input: { properties: {} } } },
      hooks: { result: { description: "异步地补充一个字段，演示钩子可以是 async", run: async (r, ctx) => { sc = ctx.scenario; await new Promise((x) => setTimeout(x, 5)); return { ...r, extra: true }; } } },
    });
    const t = await run(d, {}, {}, "t#s1");
    assert.equal((t.result as any).extra, true);
    assert.equal(sc, "s1");
  });
  it("钩子在 output 校验之前运行：校验的是钩子返回的最终结果", async () => {
    const d = (required: string[]) => ({ ...hook((r) => ({ cost: 1 })), output: { type: "object", required } } as CapabilityDef);
    assert.equal((await run(d(["cost"]))).status, "succeeded");
    assert.equal((await run(d(["data"]))).error!.code, "RESULT_INVALID");
  });
  it("钩子在 materializeOutput 之前运行", async () => {
    const order: string[] = [];
    const d = hook((r) => (order.push("hook"), r));
    await run(d, {}, { artifacts: { materializeOutput: (r) => (order.push("materialize"), r) } });
    assert.deepEqual(order, ["hook", "materialize"]);
  });
  it("返回 undefined 或抛异常 → failed(RESULT_INVALID)，错误里说清楚", async () => {
    const u = await run(hook(() => undefined));
    assert.equal(u.error!.code, "RESULT_INVALID");
    assert.match(u.error!.message, /result hook returned undefined/);
    const t = await run(hook(() => { throw new Error("kaboom"); }));
    assert.equal(t.error!.code, "RESULT_INVALID");
    assert.match(t.error!.message, /result hook threw: kaboom/);
    assert.equal(t.error!.acceptedByUpstream, true); // 上游已出结果，只是整形失败
  });
  it("说明文字必填；注册报告标明不可移植；说明卡标记 portable:false", () => {
    assert.match(errOf(() => reg(hook((r) => r, "短"))), /hooks\.result\.description is required/);
    const ex = new Executor({ store: new SqliteStore(":memory:") });
    const r = ex.register(hook((x) => x));
    assert.equal(r.portable, false);
    assert.ok(r.warnings.some((w) => /result code hook \(non-portable/.test(w) && /对账/.test(w)));
    assert.equal(ex.describe("t")!.portable, false);
  });
  it("不导出到 JSON；同时有 validate 和 result 两个钩子时都被报告", () => {
    const d = cap({ hooks: { validate: { description: "校验入参里不含敏感词，保护隐私", run: () => [] }, result: { description: "把用量折算成费用写进结果里", run: (r: unknown) => r } } });
    assert.deepEqual(exportCapability(d).droppedHooks, ["validate", "result"]);
    assert.equal(reg(d).warnings.filter((w) => /code hook/.test(w)).length, 2);
  });
  it("钩子函数不进任务快照", async () => {
    const store = new SqliteStore(":memory:");
    const ex = await createExecutor({ store, fetch: fakeFetch }, [hook((r) => r)]);
    live.push(ex);
    const { taskId } = await ex.submit("t", {});
    await ex.wait(taskId, { timeoutMs: 3000 });
    assert.doesNotThrow(() => JSON.stringify(store.get(taskId)!.capabilitySnapshot));
    assert.equal(typeof (store.get(taskId)!.capabilitySnapshot as any).hooks?.result?.run, "undefined");
  });
});

describe("扩展字段 x-：开发者自定义，SDK 只保留不解释", () => {
  const d = () =>
    cap({
      "x-owner": "image-team",
      "x-billing": { paid: true, unit: "image", notes: ["每张 0.2 元"] },
      scenarios: {
        a: { "x-latency": "slow", "x-billing": { unit: "layer" }, input: { properties: {} } },
        b: { input: { properties: {} } },
      },
    } as Partial<CapabilityDef>);
  it("能力级与场景级的 x- 字段出现在说明卡；场景级覆盖能力级同名键", () => {
    const ex = new Executor({ store: new SqliteStore(":memory:") });
    ex.register(d());
    assert.deepEqual(ex.describe("t#a")!.extensions, { "x-owner": "image-team", "x-billing": { unit: "layer" }, "x-latency": "slow" });
    assert.deepEqual(ex.describe("t#b")!.extensions, { "x-owner": "image-team", "x-billing": { paid: true, unit: "image", notes: ["每张 0.2 元"] } });
  });
  it("说明卡里的扩展字段是副本", () => {
    const ex = new Executor({ store: new SqliteStore(":memory:") });
    ex.register(d());
    (ex.describe("t#b")!.extensions["x-billing"] as any).paid = false;
    assert.equal((ex.describe("t#b")!.extensions["x-billing"] as any).paid, true);
  });
  it("导出到 JSON 时保留并排在最后；不影响执行", async () => {
    const keys = Object.keys(JSON.parse(exportCapability(d()).json));
    assert.deepEqual(keys.slice(-2), ["x-billing", "x-owner"]);
    const t = await run(d(), {}, {}, "t#a");
    assert.equal(t.status, "succeeded");
  });
  it("SDK 不解释它们：内容随便写，只有名字必须以 x- 开头", () => {
    reg(cap({ "x-anything": { nested: [1, { a: null }], fn: "not interpreted" } } as Partial<CapabilityDef>));
    assert.match(errOf(() => reg(cap({ billing: { paid: true } } as Partial<CapabilityDef>))), /unknown key "billing"/);
  });
});
