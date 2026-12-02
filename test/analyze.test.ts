import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CapabilityError, Executor, TemplateSyntaxError, type CapabilityDef } from "../src/index.js";
import { parseTemplateString } from "../src/internal.js";
import { SqliteStore } from "../src/sqlite.js";
import { lookupInput } from "../src/analyze.js";

const base = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "t",
  secrets: { KEY: {} },
  input: {
    type: "object",
    required: ["prompt"],
    properties: {
      prompt: { type: "string" },
      seed: { type: "integer" },
      size: { type: "integer", default: 512 },
      tier: { enum: ["draft", "best"] },
      quality: { enum: ["low", "high"] },
      opts: { type: "object", properties: { a: { type: "string" }, b: { type: "string", default: "B" } } },
      images: { type: "array", items: { type: "string" } },
    },
  },
  http: {
    submit: {
      method: "POST",
      url: "https://h.example/v1",
      headers: { Authorization: "Bearer {{secret.KEY}}" },
      body: { prompt: "{{input.prompt}}", size: "{{input.size}}", seed: "{{input.seed?}}", tier: "{{input.tier?}}", q: "{{input.quality?}}", o: "{{input.opts?}}", i: "{{input.images?}}" },
    },
  },
  completion: { mode: "sync", result: "$.data" },
  ...over,
});

const reg = (def: CapabilityDef) => new Executor({ store: new SqliteStore(":memory:") }).register(def);
const errorsOf = (def: CapabilityDef): string => {
  try {
    reg(def);
  } catch (e) {
    assert.ok(e instanceof CapabilityError, String(e));
    return (e as Error).message;
  }
  assert.fail("expected CapabilityError");
};
const withBody = (body: unknown, extra: Partial<CapabilityDef> = {}): CapabilityDef =>
  base({ http: { submit: { method: "POST", url: "https://h.example/v1", headers: { Authorization: "Bearer {{secret.KEY}}" }, body } }, ...extra });

describe("微语言：合法语法", () => {
  const ok: Array<[string, string]> = [
    ["{{input.a}}", "整串变量"],
    ["{{ input.a.b.c }}", "允许两侧空白"],
    ["{{input.a?}}", "可选"],
    ["{{input}}", "整个入参"],
    ["{{input.images.0}}", "数组下标"],
    ["{{input.a-b_c}}", "段内允许 - _"],
    ["{{secret.API_KEY}}", "密钥"],
    ["{{secret.KEY?}}", "可选密钥"],
    ["{{taskId}}", "taskId"],
    ["{{remoteId}}", "remoteId（是否可用由上下文检查）"],
    ["Bearer {{secret.K}}", "插值"],
    ["a}}b", "文本里的 }} 是字面量"],
    ["plain", "没有标签"],
    ["", "空串"],
  ];
  for (const [src, why] of ok) {
    it(`接受 ${JSON.stringify(src)}（${why}）`, () => {
      parseTemplateString(src);
    });
  }
});

describe("微语言：一律拒绝", () => {
  const bad: Array<[string, RegExp]> = [
    ["{{}}", /empty tag/],
    ["{{ }}", /empty tag/],
    ["{{input.a", /unclosed/],
    ["{{input.a {{input.b}}", /nested or unclosed/],
    ["{{#if input.a}}x{{/if}}", /reserved syntax/],
    ["{{#each input.images}}{{/each}}", /reserved syntax/],
    ["{{^input.a}}", /reserved syntax/],
    ["{{> partial}}", /reserved syntax/],
    ["{{! comment }}", /reserved syntax/],
    ["{{{input.a}}}", /reserved syntax/],
    ["{{&input.a}}", /reserved syntax/],
    ["{{= input.a + 1 }}", /expressions are reserved/],
    ["{{input.a | upper}}", /only variable references/],
    ["{{input.a + 1}}", /only variable references/],
    ["{{input.a ? input.b : input.c}}", /only variable references/],
    ["{{input.a == 1}}", /only variable references/],
    ["{{input.a[0]}}", /invalid path segment/],
    ["{{input..a}}", /invalid path segment/],
    ["{{input.a.}}", /invalid path segment/],
    ["{{input.a ?}}", /invalid path segment/], // ? 必须紧跟引用
    ["{{nope.a}}", /Unknown template variable "nope"/],
    ["{{Input.a}}", /Unknown template variable/], // 区分大小写
    ["{{taskId.x}}", /no sub-fields/],
    ["{{remoteId.x}}", /no sub-fields/],
    ["{{secret}}", /secret reference must look like/],
    ["{{secret.A.B}}", /secret reference must look like/],
    ["{{secret.1A}}", /secret reference must look like/],
    ["{{secret.A-B}}", /secret reference must look like/],
  ];
  for (const [src, re] of bad) {
    it(`拒绝 ${JSON.stringify(src)}`, () => {
      assert.throws(() => parseTemplateString(src), (e: unknown) => e instanceof TemplateSyntaxError && re.test((e as Error).message), `got a different outcome for ${src}`);
    });
  }
});

describe("注册时静态检查：错误（拒绝注册）", () => {
  it("语法错误带精确位置", () => {
    const msg = errorsOf(withBody({ a: { b: ["ok", "{{#if x}}"] } }));
    assert.match(msg, /http\.submit\.body\.a\.b\[1\]: .*reserved syntax/);
  });

  it("一次报告所有问题，而不是只报第一个", () => {
    const msg = errorsOf(withBody({ a: "{{input.nope}}", b: "{{input.nope2}}", c: "{{ x y }}" }));
    assert.match(msg, /body\.a/);
    assert.match(msg, /body\.b/);
    assert.match(msg, /body\.c/);
  });

  it("引用了入参里没有声明的字段（即使带 ?）", () => {
    const msg = errorsOf(withBody({ a: "{{input.ghost?}}" }));
    assert.match(msg, /\{\{input\.ghost\?\}\} refers to "input\.ghost"/);
    assert.match(msg, /can never have a value/);
  });

  it("嵌套路径里不存在的层级，指出具体在哪一层", () => {
    assert.match(errorsOf(withBody({ a: "{{input.opts.zzz}}" })), /refers to "input\.opts\.zzz"/);
    assert.match(errorsOf(withBody({ a: "{{input.prompt.sub}}" })), /refers to "input\.prompt\.sub"/); // 字符串没有子字段
  });

  it("{{remoteId}} 不能出现在提交请求里，可以出现在 poll/cancel", () => {
    assert.match(errorsOf(withBody({ a: "{{remoteId}}" })), /only available in poll and cancel/);
    const poll = base({
      http: {
        submit: { method: "POST", url: "https://h.example/v1", body: "{{input}}" },
        poll: { method: "GET", url: "https://h.example/v1/{{remoteId}}" },
        cancel: { method: "DELETE", url: "https://h.example/v1/{{remoteId}}" },
      },
      completion: { mode: "poll", remoteId: "$.id", status: { path: "$.s", map: { x: "succeeded" } } },
    });
    reg(poll);
  });

  it("URL 字面前缀必须是 http(s)；整串引用除外", () => {
    const mk = (url: string) => base({ http: { submit: { method: "POST", url, body: "{{input}}" } } });
    assert.match(errorsOf(mk("ftp://x")), /must start with http/);
    assert.match(errorsOf(mk("/relative")), /must start with http/);
    assert.match(errorsOf(mk("h.example/v1")), /must start with http/);
    reg(mk("{{input.prompt}}"));
    reg(mk("HTTPS://h.example/v1"));
  });

  it("提取路径只允许确定性子集", () => {
    for (const bad of ["id", "$.a[*]", "$..a", "$.a[?(@.x==1)]", "$.a[0:2]", "$.a[0,1]", "$.a[", "$.*", "$.a b", ""]) {
      const def = base({ completion: { mode: "sync", result: bad } });
      assert.match(errorsOf(def), /completion\.result.*not a supported path/, `should reject ${JSON.stringify(bad)}`);
    }
    for (const good of ["$", "$.a", "$.a.b-c_d", "$.a[0].b", "$['a b']", '$["x"][2]']) {
      reg(base({ completion: { mode: "sync", result: good } }));
    }
  });

  it("poll 模式下 status.path / remoteId / error / progress 都检查", () => {
    const def = base({
      http: { submit: { method: "POST", url: "https://h.example", body: "{{input}}" }, poll: { method: "GET", url: "https://h.example/{{remoteId}}" } },
      completion: { mode: "poll", remoteId: "$..id", status: { path: "$.a[*]", map: { x: "running" } }, error: "msg", progress: "$.p[?(@)]" },
    });
    const msg = errorsOf(def);
    for (const w of ["completion.remoteId", "completion.status.path", "completion.error", "completion.progress"]) assert.match(msg, new RegExp(w.replace(/\./g, "\\.")));
  });

  it("intentMap 必须自洽：字段、枚举值、补丁键都要存在", () => {
    assert.match(errorsOf(base({ intentMap: { ghost: { a: { size: 1 } } } })), /intentMap\.ghost: "ghost" is not a declared input property/);
    assert.match(errorsOf(base({ intentMap: { tier: { medium: { quality: "low" } } } })), /intentMap\.tier\.medium: "medium" is not one of the declared enum values/);
    assert.match(errorsOf(base({ intentMap: { tier: { draft: { nope: 1 } } } })), /intentMap\.tier\.draft\.nope: "nope" is not a declared input property/);
    reg(base({ intentMap: { tier: { draft: { quality: "low" }, best: { quality: "high" } } } }));
  });
});

describe("注册时静态检查：警告（允许注册）", () => {
  it("可选且无默认值、没有 ? → 警告；带 ?、必填、有默认值 → 不警告", () => {
    const r = reg(withBody({ a: "{{input.seed}}", b: "{{input.seed?}}", c: "{{input.prompt}}", d: "{{input.size}}" }, { intentMap: undefined }));
    const w = r.warnings.filter((x) => x.includes("may be absent"));
    assert.equal(w.length, 1);
    assert.match(w[0]!, /\{\{input\.seed\}\}.*http\.submit\.body\.a/);
  });

  it("嵌套：父级可选则整条链不保证；子级默认值只在父级存在时才生效", () => {
    const warn = (ref: string) => reg(withBody({ a: `{{${ref}}}` })).warnings.filter((x) => x.includes("may be absent")).length;
    assert.equal(warn("input.opts.b"), 1); // b 有默认，但 opts 本身可选且无默认
    assert.equal(warn("input.opts.a"), 1);
    assert.equal(warn("input.images.0"), 1); // 下标可能越界
    assert.equal(warn("input.prompt"), 0);
  });

  it("若字段可由 intentMap 补充，则不警告", () => {
    const def = withBody({ a: "{{input.quality}}", t: "{{input.tier?}}" }, { intentMap: { tier: { draft: { quality: "low" }, best: { quality: "high" } } } });
    assert.equal(reg(def).warnings.filter((x) => x.includes("may be absent")).length, 0);
  });

  it("声明了但从未被引用的入参 → 警告；整体引用 {{input}} 时不检查", () => {
    const r = reg(withBody({ a: "{{input.prompt}}" }));
    assert.ok(r.warnings.some((w) => w.includes("input.seed is declared but never referenced")));
    assert.ok(!r.warnings.some((w) => w.includes("input.prompt is declared")));
    assert.equal(reg(withBody("{{input}}")).warnings.length, 0);
  });

  it("intentMap 的触发字段算“已使用”", () => {
    const r = reg(withBody({ a: "{{input.prompt}}" }, { intentMap: { tier: { draft: { quality: "low" } } } }));
    assert.ok(!r.warnings.some((w) => w.includes("input.tier is declared")));
  });

  it("警告会通过 logger 输出", () => {
    const logs: any[] = [];
    const ex = new Executor({ store: new SqliteStore(":memory:"), logger: (e) => logs.push(e) });
    ex.register(withBody({ a: "{{input.prompt}}" }));
    assert.ok(logs.some((l) => l.level === "warn" && l.msg === "capability warning" && l.capabilityId === "t"));
  });
});

describe("注册报告", () => {
  it("给出去重排序的入参引用与密钥清单", () => {
    const r = reg(
      base({
        secrets: { A_KEY: {}, B_KEY: {} },
        http: {
          submit: { method: "POST", url: "https://h.example", headers: { A: "{{secret.B_KEY}}", C: "{{secret.A_KEY}}" }, body: { x: "{{input.prompt}}", y: "{{input.prompt}}", z: "{{input.opts.a?}}" } },
        },
      }),
    );
    assert.deepEqual(r.secrets, ["A_KEY", "B_KEY"]);
    assert.deepEqual(r.inputRefs, ["input.opts.a", "input.prompt"]);
  });
});

describe("入参 Schema 查找（lookupInput）", () => {
  it("组合/开放对象不误报", () => {
    assert.deepEqual(lookupInput({ type: "object", anyOf: [{ properties: { a: {} } }] }, ["a"]), { status: "dynamic" });
    assert.deepEqual(lookupInput({ type: "object", additionalProperties: true }, ["a"]), { status: "dynamic" });
    assert.deepEqual(lookupInput({ type: "object", properties: { o: { type: "object", additionalProperties: { type: "string" } } } }, ["o", "x"]), { status: "dynamic" });
    assert.deepEqual(lookupInput({ type: "object", properties: { x: {} } }, ["x", "y"]), { status: "dynamic" }); // {} = 任意类型
  });
  it("其余缺失都是确定错误", () => {
    assert.equal(lookupInput({ type: "object", properties: {} }, ["a"]).status, "missing");
    assert.equal(lookupInput({ type: "object", properties: { n: { type: "integer" } } }, ["n", "x"]).status, "missing");
  });
  it("动态模式下注册不报错", () => {
    reg(
      withBody({ a: "{{input.anything.goes}}" }, {
        input: { type: "object", additionalProperties: true, properties: { prompt: { type: "string" } } },
        intentMap: undefined,
      }),
    );
  });
});

describe("运行时与静态检查一致", () => {
  it("运行时遇到非法模板（旧快照/绕过注册）按 CONFIG 失败，而不是崩溃", async () => {
    const { createExecutor } = await import("../src/index.js");
    const store = new SqliteStore(":memory:");
    const ex = await createExecutor({ store, secrets: () => "fake-secret-0001" });
    // 绕过 register，直接塞一个非法定义的任务记录
    const def = withBody({ a: "{{#if x}}" });
    store.insert({
      id: "00000000-0000-7000-8000-000000000001", capabilityId: "t", capabilityVersion: "1", capabilitySnapshot: def,
      status: "pending", submitting: false, input: { prompt: "x" }, submitAttempts: 0, pollCount: 0, pollFailures: 0,
      createdAt: 1, updatedAt: 1,
    });
    ex.stop();
    const ex2 = await createExecutor({ store, secrets: () => "fake-secret-0001" });
    const t = (await ex2.wait("00000000-0000-7000-8000-000000000001", { timeoutMs: 2000 }))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "CONFIG");
    assert.match(t.error!.message, /reserved syntax/);
    ex2.stop();
  });
});
