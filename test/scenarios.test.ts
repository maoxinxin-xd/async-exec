import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityError, Executor, ScenarioError, CapabilityNotFoundError, createExecutor, type CapabilityDef, type CheckDef, type ExecutorOptions } from "../src/index.js";
import { parseAddress, project, runChecks } from "../src/internal.js";
import { SqliteStore } from "../src/sqlite.js";

const sent: Array<{ url: string; body: any }> = [];
const fakeFetch: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return new Response(JSON.stringify({ data: [{ url: "https://cdn.example/a.png" }] }), { status: 200, headers: { "content-type": "application/json" } });
};
const live: Executor[] = [];
afterEach(() => {
  while (live.length) live.pop()!.stop();
  sent.length = 0;
});

const cap = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "t",
  input: {
    type: "object",
    properties: { model: { type: "string", default: "m1" }, quality: { type: "string", enum: ["low", "high"] } },
  },
  scenarios: {
    generate: {
      summary: "生成", when: "要生成新图时",
      input: {
        required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1 },
          size: { type: "string", pattern: "^(1K|2K|[1-9][0-9]{2,4}x[1-9][0-9]{2,4})$" },
          background: { type: "string", enum: ["opaque"] },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", min: 921_600, max: 4_624_220, ratio: [1 / 16, 16] }],
      example: { prompt: "x" },
    },
    layers: {
      summary: "拆图层",
      fixed: { layer: true },
      input: { required: ["image"], properties: { image: { type: "string" }, size: { type: "string", enum: ["1K", "2K"] } } },
      example: { image: "https://x.example/y.png" },
    },
    rgba: {
      fixed: { background: "transparent" },
      omit: ["quality"],
      input: { required: ["prompt", "image"], properties: { prompt: { type: "string" }, image: { type: "string" } } },
    },
  },
  http: { submit: { method: "POST", url: "https://h.example.com/x", body: "{{input}}" } },
  completion: { mode: "sync" },
  ...over,
});
const mkExec = (opts: Partial<ExecutorOptions> = {}) => new Executor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts });
async function start(def: CapabilityDef = cap(), opts: Partial<ExecutorOptions> = {}) {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts }, [def]);
  live.push(ex);
  return ex;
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
async function submit(ex: Executor, address: string, params: unknown) {
  const { taskId } = await ex.submit(address, params);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
}

describe("场景：投影（共享 + 增量 → 扁平 Schema）", () => {
  it("parseAddress", () => {
    assert.deepEqual(parseAddress("a.b#c"), { id: "a.b", scenario: "c" });
    assert.deepEqual(parseAddress("a.b"), { id: "a.b" });
  });
  it("共享字段继承；场景字段覆盖/新增；omit 去掉共享字段；required 替换", () => {
    const g = project(cap(), "generate").schema as any;
    assert.deepEqual(Object.keys(g.properties), ["model", "quality", "prompt", "size", "background"]);
    assert.deepEqual(g.required, ["prompt"]);
    const r = project(cap(), "rgba").schema as any;
    assert.deepEqual(Object.keys(r.properties), ["model", "prompt", "image"]); // quality 被 omit
    assert.deepEqual(r.required, ["prompt", "image"]);
    assert.deepEqual(project(cap(), "rgba").fixed, { background: "transparent" });
  });
  it("场景不写 required 时，沿用共享 required 中仍存在的字段", () => {
    const d = cap({ input: { type: "object", required: ["model", "quality"], properties: { model: { type: "string", default: "m" }, quality: { type: "string" } } } });
    d.scenarios!.rgba!.input = { properties: { prompt: { type: "string" } } };
    assert.deepEqual((project(d, "rgba").schema as any).required, ["model"]); // quality 被 omit，不再必填
  });
  it("场景同名字段整体覆盖共享定义", () => {
    const d = cap();
    d.scenarios!.generate!.input!.properties!.quality = { type: "string", enum: ["ultra"] };
    assert.deepEqual((project(d, "generate").schema as any).properties.quality, { type: "string", enum: ["ultra"] });
    assert.deepEqual((project(d, "layers").schema as any).properties.quality, { type: "string", enum: ["low", "high"] });
  });
  it("无场景的能力原样返回 input", () => {
    const flat = cap({ scenarios: undefined });
    assert.equal(project(flat).schema, flat.input);
  });
  it("投影后的 Schema 没有任何条件/组合关键字", async () => {
    const ex = mkExec();
    ex.register(cap());
    for (const c of ex.listCapabilities()) assert.ok(!/"(allOf|anyOf|oneOf|if|then|else|not)"/.test(JSON.stringify(c.inputSchema)), c.address);
  });
});

describe("场景：寻址与调用", () => {
  it("有场景的能力必须写 #场景：缺失/不存在/多余都直接抛 ScenarioError，并列出可选项", async () => {
    const ex = await start();
    await assert.rejects(ex.submit("t", { prompt: "x" }), (e: unknown) => e instanceof ScenarioError && /generate, layers, rgba/.test((e as Error).message) && /t#generate/.test((e as Error).message));
    await assert.rejects(ex.submit("t#nope", {}), (e: unknown) => e instanceof ScenarioError && /no scenario "nope"; available: generate, layers, rgba/.test((e as Error).message));
    await assert.rejects(ex.submit("zzz#generate", {}), CapabilityNotFoundError);
    const flat = await start(cap({ id: "flat", scenarios: undefined, input: { type: "object", properties: { a: { type: "string" } } } }));
    await assert.rejects(flat.submit("flat#x", {}), (e: unknown) => e instanceof ScenarioError && /has no scenarios/.test((e as Error).message));
    assert.equal((await submit(flat, "flat", { a: "1" })).status, "succeeded");
  });

  it("fixed 由 SDK 合入：请求体与任务入参都带上；任务记录带 scenario", async () => {
    const ex = await start();
    const t = await submit(ex, "t#layers", { image: "https://x.example/a.png", size: "1K" });
    assert.equal(t.status, "succeeded");
    assert.equal(t.scenario, "layers");
    assert.equal(t.capabilityId, "t");
    assert.deepEqual(sent[0]!.body, { model: "m1", image: "https://x.example/a.png", size: "1K", layer: true });
    assert.deepEqual(t.input, sent[0]!.body);
  });

  it("共享字段的默认值在每个场景都生效", async () => {
    const ex = await start();
    await submit(ex, "t#generate", { prompt: "x" });
    await submit(ex, "t#rgba", { prompt: "x", image: "https://x.example/i.png" });
    assert.equal(sent[0]!.body.model, "m1");
    assert.equal(sent[1]!.body.model, "m1");
    assert.equal(sent[1]!.body.background, "transparent");
    assert.equal("quality" in sent[1]!.body, false);
  });

  it("每个场景各用各的必填项", async () => {
    const ex = await start();
    assert.equal((await submit(ex, "t#generate", {})).error!.message, 'missing required field "prompt"');
    assert.match((await submit(ex, "t#layers", { size: "1K" })).error!.message, /missing required field "image"/);
    assert.match((await submit(ex, "t#rgba", { prompt: "x" })).error!.message, /missing required field "image"/);
    assert.equal(sent.length, 0);
  });

  it("clientRequestId 去重按场景区分；同场景返回同一任务；list 可按场景过滤", async () => {
    const ex = await start();
    const a = await ex.submit("t#generate", { prompt: "x" }, { clientRequestId: "k" });
    const b = await ex.submit("t#generate", { prompt: "x" }, { clientRequestId: "k" });
    const c = await ex.submit("t#layers", { image: "https://x.example/a.png" }, { clientRequestId: "k" });
    assert.equal(a.taskId, b.taskId);
    assert.notEqual(a.taskId, c.taskId);
    await ex.wait(a.taskId, { timeoutMs: 3000 });
    await ex.wait(c.taskId, { timeoutMs: 3000 });
    const only = await ex.list({ scenario: "layers" });
    assert.deepEqual(only.items.map((t) => t.id), [c.taskId]);
  });

  it("输出校验按场景编译，重启后从快照恢复的场景任务仍可完成", async () => {
    const store = new SqliteStore(":memory:");
    const ex0 = await createExecutor({ store, fetch: fakeFetch }, [cap()]);
    ex0.stop();
    store.insert({
      id: "00000000-0000-7000-8000-0000000000b1", capabilityId: "t", scenario: "layers", capabilityVersion: "1", capabilitySnapshot: cap(),
      status: "pending", submitting: false, input: { model: "m1", image: "https://x.example/a.png", layer: true },
      submitAttempts: 0, pollCount: 0, pollFailures: 0, createdAt: 1, updatedAt: 1,
    });
    const ex = await createExecutor({ store, fetch: fakeFetch });
    live.push(ex);
    const t = (await ex.wait("00000000-0000-7000-8000-0000000000b1", { timeoutMs: 3000 }))!;
    assert.equal(t.status, "succeeded");
    assert.equal(t.scenario, "layers");
  });
});

describe("场景：报错能自救", () => {
  it("字段在别的场景可用 → 指出去哪个场景", async () => {
    const ex = await start();
    const t = await submit(ex, "t#layers", { image: "https://x.example/a.png", prompt: "x" });
    assert.equal(t.status, "failed");
    assert.match(t.error!.message, /unknown field "prompt" in scenario "layers": it is available in scenario "generate", "rgba" \(use "t#generate"\)/);
    assert.match(t.error!.message, /Fields available here: model, quality, image, size/);
  });
  it("字段是别的场景的固定值 → 说明由谁自动设置", async () => {
    const ex = await start();
    const t = await submit(ex, "t#generate", { prompt: "x", layer: true });
    assert.match(t.error!.message, /field "layer" cannot be set in scenario "generate": scenario "layers" sets it automatically \(use "t#layers"\)/);
  });
  it("拼写接近 → did you mean（无场景的能力同样适用）", async () => {
    const ex = await start();
    assert.match((await submit(ex, "t#generate", { prompt: "x", sizee: "1K" })).error!.message, /did you mean "size"\?/);
    const flat = await start(cap({ id: "flat", scenarios: undefined, input: { type: "object", properties: { prompt: { type: "string" }, size: { type: "string" } } } }));
    const t = await submit(flat, "flat", { promt: "x" });
    assert.match(t.error!.message, /unknown field "promt" — did you mean "prompt"\?/);
    assert.match(t.error!.message, /Fields available: prompt, size/);
  });
  it("枚举错误列出全部合法值；details 是结构化问题列表", async () => {
    const ex = await start();
    const t = await submit(ex, "t#layers", { image: "https://x.example/a.png", size: "4K" });
    assert.equal(t.error!.message, '/size must be one of: "1K", "2K"');
    assert.deepEqual((t.error!.details as any[])[0], { path: "/size", keyword: "enum", allowed: ["1K", "2K"], message: '/size must be one of: "1K", "2K"' });
  });
  it("嵌套对象里的未知字段带路径", async () => {
    const d = cap();
    d.scenarios!.generate!.input!.properties!.opts = { type: "object", properties: { a: { type: "string" } } };
    const ex = await start(d);
    const t = await submit(ex, "t#generate", { prompt: "x", opts: { zzz: 1 } });
    assert.match(t.error!.message, /\/opts has unknown field "zzz"/);
  });
});

describe("场景：内置检查 pixelArea", () => {
  const checks = [{ kind: "pixelArea" as const, field: "size", min: 921_600, max: 4_624_220, ratio: [1 / 16, 16] as [number, number] }];
  it("边界含端点；档位等非 宽x高 的值跳过", () => {
    for (const size of ["1280x720", "2048x2048", "1K", "2K"]) assert.deepEqual(runChecks(checks, { size }), [], size);
    assert.deepEqual(runChecks(checks, {}), []);
    assert.deepEqual(runChecks(checks, { size: 5 }), []);
  });
  it("像素过小/过大、宽高比过大，各给出说明", () => {
    assert.match(runChecks(checks, { size: "512x512" })[0]!, /512x512 has 262144 pixels; the allowed total is 921600–4624220/);
    assert.match(runChecks(checks, { size: "2880x2880" })[0]!, /has 8294400 pixels/);
    const r = runChecks(checks, { size: "4000x100" });
    assert.ok(r.some((m) => /aspect ratio 40\.000; the allowed width\/height ratio is 0\.0625–16/.test(m)), r.join(" | "));
  });
  it("提交时执行：不通过即 failed(VALIDATION) 且不发请求", async () => {
    const ex = await start();
    const t = await submit(ex, "t#generate", { prompt: "x", size: "512x512" });
    assert.equal(t.error!.code, "VALIDATION");
    assert.match(t.error!.message, /262144 pixels/);
    assert.equal(sent.length, 0);
    assert.equal((await submit(ex, "t#generate", { prompt: "x", size: "2048x1024" })).status, "succeeded");
  });
  it("Schema 先于检查：类型不对只报 Schema 的错", async () => {
    const ex = await start();
    const t = await submit(ex, "t#generate", { prompt: "x", size: 5 });
    assert.doesNotMatch(t.error!.message, /pixels/);
  });
});

describe("场景：注册期校验", () => {
  const bad = (patch: (d: CapabilityDef) => void) => {
    const d = cap();
    patch(d);
    return errOf(() => mkExec().register(d));
  };
  it("结构错误一次性报全，且带位置", () => {
    const msg = bad((d) => {
      (d.scenarios as any)["bad name"] = { summary: "x" };
      (d.scenarios as any).extra = { nope: 1 };
      d.scenarios!.layers!.omit = ["ghost"];
      d.scenarios!.generate!.input!.required = ["prompt", "ghost2"];
    });
    assert.match(msg, /scenarios\.bad name: name must match/);
    assert.match(msg, /scenarios\.extra: unknown key "nope"/);
    assert.match(msg, /scenarios\.layers\.omit: "ghost" is not a shared input property/);
    assert.match(msg, /scenarios\.generate\.input\.required: "ghost2" is not a field of this scenario/);
  });
  it("scenarios 为空对象 / 场景 input 带非法键", () => {
    assert.match(bad((d) => (d.scenarios = {})), /scenarios must be a non-empty object/);
    assert.match(bad((d) => ((d.scenarios!.generate!.input as any).additionalProperties = true)), /input: unknown key "additionalProperties"/);
  });
  it("fixed 不能与场景可见的入参字段重名", () => {
    assert.match(bad((d) => (d.scenarios!.layers!.fixed = { image: "x" })), /fixed: "image" is also a visible input field/);
    assert.match(bad((d) => (d.scenarios!.layers!.fixed = { model: "x" })), /fixed: "model" is also a visible input field/); // 共享字段同样
  });
  it("检查定义：未知 kind / 字段不存在 / min>max / ratio 非法 / 空检查", () => {
    const msg = bad((d) => {
      d.scenarios!.generate!.checks = [
        { kind: "volume" } as any,
        { kind: "pixelArea", field: "ghost", min: 1 },
        { kind: "pixelArea", field: "size", min: 9, max: 1 },
        { kind: "pixelArea", field: "size", ratio: [2, 1] },
        { kind: "pixelArea", field: "size" },
      ];
    });
    assert.match(msg, /checks\[0\]: unknown check kind "volume"/);
    assert.match(msg, /checks\[1\]\.field: "ghost" is not a field of this scenario/);
    assert.match(msg, /checks\[2\]: min is greater than max/);
    assert.match(msg, /checks\[3\]\.ratio must be \[min, max\]/);
    assert.match(msg, /checks\[4\]: pixelArea needs at least one of/);
  });
  it("示例必须按本场景完整校验通过", () => {
    const msg = bad((d) => (d.scenarios!.layers!.example = { image: "x", size: "9K" }));
    assert.match(msg, /scenarios\.layers\.example is invalid: \/size must be one of: "1K", "2K"/);
    assert.match(bad((d) => (d.scenarios!.generate!.example = { size: "1K" })), /scenarios\.generate\.example is invalid: missing required field "prompt"/);
    assert.match(bad((d) => (d.scenarios!.generate!.example = { prompt: "x", size: "512x512" })), /example is invalid: .*262144 pixels/);
  });
  it("场景里的 JSON Schema 写错：指出是哪个场景", () => {
    assert.match(bad((d) => ((d.scenarios!.layers!.input!.properties as any).image = { type: "nope" })), /scenario "layers": /);
  });
  it("合法定义的报告：场景列表、可移植", () => {
    const r = mkExec().register(cap());
    assert.deepEqual(r.scenarios, ["generate", "layers", "rgba"]);
    assert.equal(r.portable, true);
    assert.deepEqual(r.warnings.filter((w) => !w.includes("never referenced")), []);
  });
});

describe("场景：部署层默认值与意图映射只补本场景可见的字段", () => {
  it("defaults：键为 id 或 id#场景（后者优先）；不可见字段静默忽略，不会破坏其他场景", async () => {
    const ex = await start(cap(), { defaults: { t: { quality: "high", size: "1K", ghost: 1 }, "t#layers": { size: "2K" } } });
    const g = await submit(ex, "t#generate", { prompt: "x" });
    assert.equal(g.status, "succeeded", JSON.stringify(g.error));
    assert.equal(sent[0]!.body.quality, "high");
    assert.equal(sent[0]!.body.size, "1K");
    assert.equal("ghost" in sent[0]!.body, false);
    const l = await submit(ex, "t#layers", { image: "https://x.example/a.png" });
    assert.equal(l.status, "succeeded", JSON.stringify(l.error));
    assert.equal(sent[1]!.body.size, "2K"); // 场景级覆盖通用
    assert.equal(sent[1]!.body.quality, "high");
    const r = await submit(ex, "t#rgba", { prompt: "x", image: "https://x.example/a.png" });
    assert.equal(r.status, "succeeded", JSON.stringify(r.error)); // rgba 没有 quality/size：默认值被静默忽略
    assert.equal("quality" in sent[2]!.body, false);
  });
  it("defaults 不能覆盖场景 fixed", async () => {
    const ex = await start(cap(), { defaults: { t: { layer: false, background: "opaque" } } });
    await submit(ex, "t#layers", { image: "https://x.example/a.png" });
    assert.equal(sent[0]!.body.layer, true);
    await submit(ex, "t#rgba", { prompt: "x", image: "https://x.example/a.png" });
    assert.equal(sent[1]!.body.background, "transparent");
  });
});

describe("场景：代码钩子（最后手段，不可移植）", () => {
  const withHook = (run: any, description = "提示词不得包含手机号，防止个人信息进入上游") => cap({ hooks: { validate: { description, run } } });
  it("必须带 ≥10 字的文字说明，且 run 必须是函数", () => {
    assert.match(errOf(() => mkExec().register(withHook(() => [], "短"))), /hooks\.validate\.description is required/);
    assert.match(errOf(() => mkExec().register(cap({ hooks: { validate: { description: "x".repeat(20) } as any } }))), /hooks\.validate must be/);
    assert.match(errOf(() => mkExec().register(cap({ hooks: { other: 1 } as any }))), /hooks: unknown key "other"/);
  });
  it("报告标明不可移植，并把说明写进警告；说明卡同样标记", () => {
    const ex = mkExec();
    const r = ex.register(withHook(() => []));
    assert.equal(r.portable, false);
    assert.ok(r.warnings.some((w) => /non-portable/.test(w) && /手机号/.test(w)));
    assert.equal(ex.describe("t#generate")!.portable, false);
  });
  it("在 Schema 与内置检查之后运行；返回问题 → VALIDATION；拿到的入参不含 fixed 且带场景", async () => {
    const seen: any[] = [];
    const ex = await start(withHook((input: any, ctx: any) => {
      seen.push({ input, ctx });
      return /1\d{10}/.test(input.prompt ?? "") ? ["prompt looks like it contains a phone number"] : [];
    }));
    const bad = await submit(ex, "t#generate", { prompt: "call 13800138000" });
    assert.equal(bad.error!.code, "VALIDATION");
    assert.match(bad.error!.message, /phone number/);
    assert.equal(sent.length, 0);
    const ok = await submit(ex, "t#layers", { image: "https://x.example/a.png" });
    assert.equal(ok.status, "succeeded");
    assert.deepEqual(seen.at(-1), { input: { model: "m1", image: "https://x.example/a.png" }, ctx: { scenario: "layers" } }); // 没有 fixed 的 layer
    // Schema 已经失败时不运行钩子
    seen.length = 0;
    await submit(ex, "t#generate", {});
    assert.equal(seen.length, 0);
  });
  it("支持异步钩子；抛异常 → failed(CONFIG)，不发请求", async () => {
    const ex = await start(withHook(async (i: any) => {
      if (i.prompt === "boom") throw new Error("kaboom");
      await new Promise((r) => setTimeout(r, 5));
    }));
    assert.equal((await submit(ex, "t#generate", { prompt: "fine" })).status, "succeeded");
    sent.length = 0;
    const t = await submit(ex, "t#generate", { prompt: "boom" });
    assert.equal(t.error!.code, "CONFIG");
    assert.match(t.error!.message, /validate hook threw: kaboom/);
    assert.equal(sent.length, 0);
  });
  it("函数不会进入任务快照；去掉钩子重新注册后不再运行", async () => {
    const store = new SqliteStore(":memory:");
    const ex = await createExecutor({ store, fetch: fakeFetch }, [withHook(() => [])]);
    live.push(ex);
    const t = await submit(ex, "t#generate", { prompt: "x" });
    const rec = store.get(t.id)!;
    assert.doesNotThrow(() => JSON.stringify(rec.capabilitySnapshot));
    assert.equal(typeof (rec.capabilitySnapshot as any).hooks?.validate?.run, "undefined");
    ex.register(cap({ version: "2" }));
    assert.equal(ex.describe("t#generate")!.portable, true);
  });
});

describe("场景：静态分析按场景检查模板引用", () => {
  const withBody = (body: unknown, extra: Partial<CapabilityDef> = {}) => cap({ http: { submit: { method: "POST", url: "https://h.example.com/x", body } }, ...extra });
  const reg = (d: CapabilityDef) => mkExec().register(d);

  it("所有场景都没有的字段 → 报错（与无场景能力同一措辞）", () => {
    assert.match(errOf(() => reg(withBody({ a: "{{input.ghost}}" }))), /\{\{input\.ghost\}\} refers to "input\.ghost", which is not declared in the input schema/);
  });
  it("只在部分场景存在的字段：没写 ? 是错误（运行时必然失败），写了 ? 通过", () => {
    const msg = errOf(() => reg(withBody({ p: "{{input.prompt}}" })));
    assert.match(msg, /http\.submit\.body\.p: \{\{input\.prompt\}\} is not available in scenario "layers"/);
    assert.doesNotMatch(msg, /scenario "generate"|scenario "rgba"/); // prompt 在这两个场景里都有
    assert.match(msg, /write \{\{input\.prompt\?\}\}/);
    reg(withBody({ p: "{{input.prompt?}}", i: "{{input.image?}}", m: "{{input.model}}" }));
  });
  it("场景 fixed 的字段对模板“必有”：引用不报错也不警告", () => {
    const r = reg(withBody({ l: "{{input.layer?}}", b: "{{input.background?}}", p: "{{input.prompt?}}", i: "{{input.image?}}", m: "{{input.model}}" }));
    assert.deepEqual(r.warnings.filter((w) => /may be absent/.test(w)), []);
  });
  it("必有引用：fixed 在拥有它的场景里保证存在", () => {
    // layer 只在 layers 场景里是 fixed；写成非可选会在其他场景失败 → 错误
    assert.match(errOf(() => reg(withBody({ l: "{{input.layer}}" }))), /not available in scenario "generate"/);
  });
  it("可选且无默认值的字段警告带场景标签（每个可见该字段的场景各一条）", () => {
    const d = withBody({ s: "{{input.size?}}", q: "{{input.quality}}", i: "{{input.image?}}", p: "{{input.prompt?}}" });
    delete d.scenarios!.rgba!.omit; // 让 quality 在三个场景里都可见
    const w = reg(d).warnings.filter((x) => /may be absent/.test(x));
    for (const sc of ["generate", "layers", "rgba"]) assert.ok(w.some((x) => /\{\{input\.quality\}\}/.test(x) && x.includes(`[scenario "${sc}"]`)), `${sc}\n${w.join("\n")}`);
  });
  it("引用被某场景 omit 掉的字段且没写 ? → 报错（该场景里必然缺值）", () => {
    assert.match(errOf(() => reg(withBody({ q: "{{input.quality}}" }))), /\{\{input\.quality\}\} is not available in scenario "rgba"/);
  });
  it("未使用字段提示按所有场景的并集；fixed 字段不算“声明了没用”", () => {
    const r = reg(withBody({ p: "{{input.prompt?}}", m: "{{input.model}}" }));
    const unused = r.warnings.filter((w) => /never referenced/.test(w));
    assert.ok(unused.some((w) => w.includes("input.image ")));
    assert.ok(unused.some((w) => w.includes("input.size ")));
    assert.ok(!unused.some((w) => w.includes("input.layer")), unused.join("\n"));
    assert.equal(reg(withBody("{{input}}")).warnings.filter((w) => /never referenced/.test(w)).length, 0);
  });
  it("intentMap 的字段只需在某个场景里声明", () => {
    reg(cap({ intentMap: { size: { draft: { quality: "low" } } } }));
    assert.match(errOf(() => reg(cap({ intentMap: { ghost: { a: {} } } }))), /intentMap\.ghost: "ghost" is not a declared input property/);
  });
});

describe("场景：说明卡 describe / listCapabilities", () => {
  it("每个场景一张卡：扁平 Schema、固定值、检查、示例、摘要", () => {
    const ex = mkExec();
    ex.register(cap());
    const cards = ex.listCapabilities();
    assert.deepEqual(cards.map((c) => c.address), ["t#generate", "t#layers", "t#rgba"]);
    const l = ex.describe("t#layers")!;
    assert.equal(l.scenario, "layers");
    assert.equal(l.summary, "拆图层");
    assert.deepEqual(l.fixed, { layer: true });
    assert.deepEqual(l.example, { image: "https://x.example/y.png" });
    assert.deepEqual(l.inputSchema.required, ["image"]);
    assert.equal(l.inputSchema.additionalProperties, false); // 给 agent 的就是严格校验用的那份
    assert.equal(ex.describe("t#generate")!.checks[0]!.kind, "pixelArea");
    assert.equal(ex.describe("t#generate")!.when, "要生成新图时");
  });
  it("无场景的能力一张卡，地址就是 id", () => {
    const ex = mkExec();
    ex.register(cap({ id: "flat", scenarios: undefined, input: { type: "object", properties: { a: { type: "string" } } } }));
    assert.deepEqual(ex.listCapabilities().map((c) => c.address), ["flat"]);
  });
  it("地址不存在或写法不对 → undefined；示例是副本（改它不影响定义）", () => {
    const ex = mkExec();
    ex.register(cap());
    assert.equal(ex.describe("t"), undefined);
    assert.equal(ex.describe("t#nope"), undefined);
    assert.equal(ex.describe("zzz#generate"), undefined);
    (ex.describe("t#generate")!.example as any).prompt = "tampered";
    assert.equal((ex.describe("t#generate")!.example as any).prompt, "x");
  });
});

describe("场景：SQLite 存储与旧库迁移", () => {
  it("旧库（没有 scenario 列、旧去重索引）打开时自动升级，旧数据可读，新旧去重都可用", () => {
    const dir = mkdtempSync(join(tmpdir(), "async-exec-mig-"));
    const path = join(dir, "old.db");
    try {
      const old = new Database(path);
      old.exec(`
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, capability_id TEXT NOT NULL, capability_version TEXT NOT NULL, capability_snapshot TEXT NOT NULL,
          status TEXT NOT NULL, submitting INTEGER NOT NULL DEFAULT 0, input TEXT, client_request_id TEXT, remote_id TEXT, progress REAL,
          result TEXT, error TEXT, remote_cancelled INTEGER, debug TEXT, submit_attempts INTEGER NOT NULL DEFAULT 0,
          poll_count INTEGER NOT NULL DEFAULT 0, poll_failures INTEGER NOT NULL DEFAULT 0, next_poll_at INTEGER, deadline_at INTEGER,
          created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER);
        CREATE UNIQUE INDEX uq_tasks_client_req ON tasks(capability_id, client_request_id) WHERE client_request_id IS NOT NULL;
        INSERT INTO tasks (id, capability_id, capability_version, capability_snapshot, status, input, client_request_id, created_at, updated_at)
        VALUES ('old-1', 'cap', '1', '{}', 'succeeded', '{"a":1}', 'k1', 1, 1);`);
      old.close();

      const s = new SqliteStore(path);
      const rec = s.get("old-1")!;
      assert.equal(rec.scenario, undefined);
      assert.deepEqual(rec.input, { a: 1 });
      assert.equal(s.findByClientRequestId("cap", "k1")!.id, "old-1");
      const base = { capabilityId: "cap", capabilityVersion: "1", capabilitySnapshot: {} as any, status: "pending" as const, submitting: false, input: {}, submitAttempts: 0, pollCount: 0, pollFailures: 0, createdAt: 2, updatedAt: 2 };
      s.insert({ ...base, id: "new-1", scenario: "layers", clientRequestId: "k1" }); // 同 key、不同场景：允许
      assert.equal(s.findByClientRequestId("cap", "k1", "layers")!.id, "new-1");
      assert.equal(s.findByClientRequestId("cap", "k1")!.id, "old-1");
      assert.throws(() => s.insert({ ...base, id: "new-2", scenario: "layers", clientRequestId: "k1" }), { name: "ClientRequestConflictError" }); // 同 key、同场景：拒绝
      s.close();
      // 再次打开（迁移幂等）
      const s2 = new SqliteStore(path);
      assert.equal(s2.get("new-1")!.scenario, "layers");
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("场景：内置检查 count（content 数组 + role）", () => {
  const checks: CheckDef[] = [
    { kind: "count" as const, field: "content", where: { role: "first_frame" }, min: 1, max: 1, label: "first-frame images" },
    { kind: "count" as const, field: "content", where: { type: ["image_url", "video_url"] }, max: 2 },
    { kind: "count" as const, field: "content", where: { type: "text" }, max: 1 },
  ];
  const img = (role: string) => ({ type: "image_url", image_url: { url: "https://x.example/a.png" }, role });

  it("按 where 计数：值相等或在列表里；不符合时说明有几个、期望几个", () => {
    assert.deepEqual(runChecks(checks, { content: [{ type: "text", text: "x" }, img("first_frame")] }), []);
    assert.deepEqual(runChecks(checks, { content: [img("first_frame"), img("first_frame")] }), ["content has 2 first-frame images; expected exactly 1"]);
    assert.deepEqual(runChecks(checks, { content: [{ type: "text", text: "x" }] }), ["content has 0 first-frame images; expected exactly 1"]);
    assert.match(runChecks(checks, { content: [img("first_frame"), img("x"), img("y")] }).join("\n"), /3 items matching \{"type":\["image_url","video_url"\]\}; expected at most 2/);
    assert.match(runChecks(checks, { content: [img("first_frame"), { type: "text" }, { type: "text" }] }).join("\n"), /2 items matching \{"type":"text"\}; expected at most 1/);
  });

  it("字段缺失或不是数组按 0 个计；非对象元素不计", () => {
    assert.deepEqual(runChecks(checks.slice(0, 1), {}), ["content has 0 first-frame images; expected exactly 1"]);
    assert.deepEqual(runChecks(checks.slice(0, 1), { content: ["first_frame", null, img("first_frame")] }), []);
  });

  const capWith = (scenarioChecks: unknown[], contentSchema: Record<string, unknown> = { type: "array", items: { type: "object", additionalProperties: true } }) =>
    ({
      id: "t.count",
      input: { type: "object", properties: { content: contentSchema, n: { type: "integer" } } },
      scenarios: { s: { checks: scenarioChecks } },
      http: { submit: { method: "POST", url: "https://x.example", body: "{{input}}" } },
      completion: { mode: "sync" },
    }) as unknown as CapabilityDef;

  it("注册时校验：字段必须是数组；min/max 是非负整数且至少一个；where 非空；未知 kind 列出支持的种类", () => {
    const reg = (c: unknown[], schema?: Record<string, unknown>) => () => new Executor({ store: new SqliteStore(":memory:") }).register(capWith(c, schema));
    assert.doesNotThrow(reg([{ kind: "count", field: "content", where: { role: "a" }, max: 1 }]));
    assert.throws(reg([{ kind: "count", field: "n", max: 1 }]), /"n" is not an array field/);
    assert.throws(reg([{ kind: "count", field: "content" }]), /count needs at least one of min, max/);
    assert.throws(reg([{ kind: "count", field: "content", min: 1.5 }]), /min must be a non-negative integer/);
    assert.throws(reg([{ kind: "count", field: "content", min: 3, max: 1 }]), /min is greater than max/);
    assert.throws(reg([{ kind: "count", field: "content", where: {}, max: 1 }]), /where must be a non-empty object/);
    assert.throws(reg([{ kind: "nope", field: "content" }]), /supported: "pixelArea", "count"/);
  });

  it("运行时：违反 count 的入参是 failed/VALIDATION，不发请求，details 指出检查", async () => {
    const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: async () => assert.fail("must not send") }, [
      capWith([{ kind: "count", field: "content", where: { role: "first_frame" }, min: 1, max: 1, label: "first-frame images" }]),
    ]);
    try {
      const { taskId } = await ex.submit("t.count#s", { content: [] });
      const t = (await ex.get(taskId))!;
      assert.equal(t.status, "failed");
      assert.equal(t.error!.code, "VALIDATION");
      assert.match(t.error!.message, /content has 0 first-frame images; expected exactly 1/);
      assert.equal((t.error!.details as any)[0].keyword, "check");
    } finally {
      ex.stop();
    }
  });
});
