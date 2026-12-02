/**
 * driver 机制：内置只有 http；第三方 driver（x-…）由独立的包提供，只依赖公开 API。
 * 样例 driver 见 test/fixtures/x-echo-driver.ts，样例能力见 test/fixtures/capabilities/。
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import {
  ajvEngine,
  createExecutor,
  Executor,
  loadCapability,
  MemoryStore,
  precompiledEngine,
  renderTemplate,
  setValidatorEngine,
  type CapabilityDef,
  type Driver,
  type ExecutorOptions,
} from "../src/index.js";
import { generateStandaloneValidators } from "../src/standalone.js";
import echoDriver from "./fixtures/x-echo-driver.js";

const fixture = (name: string) => loadCapability(fileURLToPath(new URL(`./fixtures/capabilities/${name}/capability.json`, import.meta.url)));
const textEcho = fixture("text.echo");
const reportExport = fixture("report.export");

const rendered: unknown[] = [];
const live: Executor[] = [];
async function mk(opts: Partial<ExecutorOptions> = {}, caps: CapabilityDef[] = [textEcho]) {
  const ex = await createExecutor({ store: new MemoryStore(), drivers: [echoDriver({ onSubmit: (r) => rendered.push(r) })], ...opts }, caps);
  live.push(ex);
  return ex;
}
async function run(address: string, input: unknown, opts: Partial<ExecutorOptions> = {}) {
  const ex = await mk(opts);
  const { taskId } = await ex.submit(address, input);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
}
afterEach(() => {
  while (live.length) live.pop()!.stop();
  rendered.length = 0;
  setValidatorEngine(ajvEngine());
});

describe("第三方 driver：只用公开 API 就能接入", () => {
  it("注册、渲染模板（缺省值、场景固定值、可选字段省略）、取结果", async () => {
    const t = await run("text.echo#upper", { text: "hello", tags: ["a"] });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    assert.deepEqual(rendered, [{ text: "hello", lang: "zh", tags: ["a"], mode: "upper" }]);
    assert.deepEqual(t.result, { text: "hello", lang: "zh", tags: ["a"], mode: "upper" });
    rendered.length = 0;
    await run("text.echo#plain", { text: "你好" });
    assert.deepEqual(rendered, [{ text: "你好", lang: "zh" }]);
  });

  it("driver 自己的结构校验在注册时生效", () => {
    const bad = { ...textEcho, id: "t.bad", execution: { driver: "x-echo", submit: "nope", url: "x" } } as unknown as CapabilityDef;
    assert.throws(() => new Executor({ store: new MemoryStore(), drivers: [echoDriver()] }).register(bad), /submit must be an object[\s\S]*unknown key "url"/);
  });

  it("renderTemplate 与 SDK 内部的模板语义一致（整串标签保留类型、? 省略）", async () => {
    const ctx = { vars: { input: { n: 3, list: [1, 2] } }, secret: async () => "s" };
    assert.deepEqual(await renderTemplate({ a: "{{input.n}}", b: "x-{{input.n}}", c: "{{input.missing?}}", d: "{{input.list}}" }, ctx), { a: 3, b: "x-3", d: [1, 2] });
  });
});

describe("driver 注册表", () => {
  const fake = (name: string): Driver => ({
    name,
    validate: () => [],
    templates: () => [],
    supportsCancel: () => false,
    submit: async () => ({ kind: "accepted", reply: { status: 200, text: '{"id":"j1"}', json: { id: "j1" } } }),
    poll: async () => ({ kind: "fatal", error: { code: "CONFIG", message: "n/a", retryable: false } as any }),
  });
  it("内置只有 http；第三方 driver 必须以 x- 命名", () => {
    assert.throws(() => new Executor({ store: new MemoryStore(), drivers: [fake("grpc")] }), /x-…[\s\S]*official drivers: http\)/);
    assert.throws(() => new Executor({ store: new MemoryStore(), drivers: [fake("cindy-media")] }), /x-/);
    assert.doesNotThrow(() => new Executor({ store: new MemoryStore(), drivers: [fake("x-grpc")] }));
  });
  it("同名可以替换内置 http driver（例如测试注入）", async () => {
    const calls: string[] = [];
    const http: Driver = { ...fake("http"), submit: async () => (calls.push("submit"), { kind: "accepted", reply: { status: 200, text: "{}", json: { id: "j1" } } }) };
    const ex = await createExecutor({ store: new MemoryStore(), drivers: [http], secrets: () => "k" }, [reportExport]);
    live.push(ex);
    await ex.submit("report.export#table", { report_id: "r1" });
    for (let i = 0; i < 100 && !calls.length; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(calls, ["submit"]);
  });
  it("未注册的 driver 名在注册能力时报错并列出可用项", () => {
    assert.throws(() => new Executor({ store: new MemoryStore() }).register(textEcho), /driver "x-echo" is not supported \(available: http\)/);
  });
});

describe("预编译校验器与 Ajv 运行时等价", () => {
  it("同一批入参：结果与错误完全一致", async () => {
    const cases: Array<[string, unknown]> = [
      ["text.echo#plain", { text: "x" }],
      ["text.echo#upper", { text: "x", lang: "en", tags: ["a", "b"] }],
      ["text.echo#plain", { text: "" }],
      ["text.echo#plain", { text: "x", seed: 1 }],
      ["text.echo#plain", { text: "x", tags: ["a", "b", "c", "d"] }],
      ["text.echo#plain", { text: "x", lang: "fr" }],
      ["text.echo#upper", { text: "x", mode: "lower" }],
      ["text.echo#plain", "not-an-object"],
    ];
    const outcome = async () => {
      const out: unknown[] = [];
      for (const [address, input] of cases) {
        rendered.length = 0;
        const t = await run(address, input);
        out.push([t.status, t.error?.code, t.error?.message, [...rendered]]);
      }
      return out;
    };
    const viaAjv = await outcome();
    const { code } = generateStandaloneValidators([textEcho]);
    const mod: { exports: any } = { exports: {} };
    new Function("module", "exports", "require", code)(mod, mod.exports, (await import("node:module")).createRequire(import.meta.url));
    setValidatorEngine(precompiledEngine(mod.exports.validators ?? mod.exports));
    const viaPre = await outcome();
    assert.deepEqual(viaPre, viaAjv);
    assert.equal((viaAjv[0] as unknown[])[0], "succeeded");
    assert.equal((viaAjv[2] as unknown[])[1], "VALIDATION");
  });
  it("缺预编译项时给出明确错误", () => {
    setValidatorEngine(precompiledEngine({}));
    assert.throws(() => new Executor({ store: new MemoryStore(), drivers: [echoDriver()] }).register(textEcho), /precompiled|not found|missing/i);
  });
});
