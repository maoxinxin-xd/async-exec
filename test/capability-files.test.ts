import assert from "node:assert/strict";
import { Ajv } from "ajv";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { CapabilityError, Executor, MemoryStore, capabilityMetaSchema, checkEvidence, exportCapability, loadCapability, loadCapabilityDir, parseCapability, registerDir, registerFile, renderCapabilityMarkdown, validateMeta, type CapabilityDef } from "../src/index.js";
import { renderMetaSchemaJson } from "../src/internal.js";
import { SqliteStore } from "../src/sqlite.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const base = (over: Record<string, unknown> = {}): CapabilityDef =>
  ({
    id: "t",
    input: { type: "object", properties: { a: { type: "string" } } },
    http: { submit: { method: "POST", url: "https://h.example.com/x", body: "{{input}}" } },
    completion: { mode: "sync" },
    ...over,
  }) as CapabilityDef;
const reg = (d: CapabilityDef) => new Executor({ store: new SqliteStore(":memory:") }).register(d);
const errOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof CapabilityError, String(e));
    return (e as Error).message;
  }
  assert.fail("expected CapabilityError");
};
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "async-exec-files-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

describe("元 Schema：结构校验（拼写错误、类型、必填）", () => {
  it("合法定义通过；顶层与各层都允许 x- 自定义键", () => {
    assert.deepEqual(validateMeta(base()), []);
    reg(base({ "x-owner": "team-a", "x-billing": { paid: true } }));
    const d = base({ scenarios: { s: { "x-note": 1, input: { required: [], properties: { a: { type: "string" } } } } }, rules: [{ text: "一条规则", "x-ticket": "T-1" }], errors: [{ match: { status: 400 }, hint: "h", "x-k": 1 }] });
    assert.deepEqual(validateMeta(d), []);
  });
  it("必填键拼错时，拼写提示排在最前面（而不是只报“completion.mode 不对”）", () => {
    const def = { id: "typo", input: { type: "object", properties: {} }, completoin: { mode: "sync" }, http: { submit: { method: "POST", url: "https://x.example" } } } as any;
    assert.throws(
      () => new Executor({ store: new MemoryStore() }).register(def),
      (e: CapabilityError) => /unknown key "completoin" — did you mean "completion"/.test(e.problems[0]!) && e.problems.some((m) => /completion\.mode/.test(m)),
    );
  });

  it("顶层拼写错误给出 did you mean 与已知键清单", () => {
    const msg = errOf(() => reg(base({ scenario: {} })));
    assert.match(msg, /\(root\): unknown key "scenario" — did you mean "scenarios"\?/);
    assert.match(msg, /Known keys: .*scenarios/);
    assert.match(msg, /Keys starting with "x-" are free/);
    assert.match(errOf(() => reg(base({ descripton: "x" }))), /did you mean "description"\?/);
  });
  it("嵌套层的拼写错误带路径：policy / completion / http / scenario / rule / errors", () => {
    assert.match(errOf(() => reg(base({ policy: { concurency: 2 } }))), /policy: unknown key "concurency" — did you mean "concurrency"\?/);
    assert.match(errOf(() => reg(base({ completion: { mode: "sync", resultt: "$.a" } }))), /completion: unknown key "resultt" — did you mean "result"\?/);
    assert.match(errOf(() => reg(base({ http: { submit: { method: "POST", url: "https://h.example.com", bodyy: {} } } }))), /http\.submit: unknown key "bodyy"/);
    assert.match(errOf(() => reg(base({ scenarios: { s: { sumary: "x" } } }))), /scenarios\.s: unknown key "sumary" — did you mean "summary"\?/);
    assert.match(errOf(() => reg(base({ errors: [{ match: { status: 400 }, hint: "h", hnt: 1 }] }))), /unknown key "hnt"/);
  });
  it("x- 不是万能的：只在定义、场景、规则、错误条目这几层允许", () => {
    assert.match(errOf(() => reg(base({ policy: { "x-foo": 1 } }))), /policy: unknown key "x-foo"/);
    assert.match(errOf(() => reg(base({ completion: { mode: "sync", "x-foo": 1 } }))), /completion: unknown key "x-foo"/);
  });
  it("类型与枚举：schemaVersion / status / tags / id", () => {
    assert.match(errOf(() => reg(base({ schemaVersion: 2 }))), /schemaVersion must be 1/);
    assert.match(errOf(() => reg(base({ status: "beta" }))), /status must be/);
    assert.match(errOf(() => reg(base({ tags: ["Image"] }))), /tags must be/);
    assert.match(errOf(() => reg(base({ tags: ["a", "a"] }))), /tags must not contain duplicates/);
  });
  it("hooks 不属于可移植定义：校验前剔除，TS 里可以有；但 JSON 里出现 hooks 会被拒绝", () => {
    const withHook = base({ hooks: { validate: { description: "校验提示词不含手机号，保护隐私", run: () => [] } } });
    assert.deepEqual(validateMeta(withHook), []);
    const text = JSON.stringify({ ...base(), hooks: { validate: { description: "x".repeat(20) } } });
    assert.match(errOf(() => parseCapability(text, "json", "c.json")), /c\.json: "hooks" cannot appear in a JSON\/YAML definition/);
    assert.match(errOf(() => parseCapability("id: t\nhooks: {}\n", "yaml", "c.yaml")), /"hooks" cannot appear/);
    // 外部契约（生成的元 Schema）同样不接受 hooks
    const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(renderMetaSchemaJson()));
    assert.equal(validate(JSON.parse(text)), false);
  });
  it("completion.result 支持路径或映射；映射值只能是路径或 { const }", () => {
    reg(base({ completion: { mode: "sync", result: { urls: "$.data", n: { const: 1 } } } }));
    assert.match(errOf(() => reg(base({ completion: { mode: "sync", result: { bad: 5 } } }))), /completion\.result/);
    assert.match(errOf(() => reg(base({ completion: { mode: "sync", result: { bad: "data" } } }))), /completion\.result\.bad: "data" is not a supported path/);
  });
  it("单一事实来源：生成的元 Schema 能独立校验真实定义（不经过 SDK）", () => {
    const ajv = new Ajv({ allErrors: true, strict: false });
    const validate = ajv.compile(JSON.parse(renderMetaSchemaJson()));
    assert.equal(validate(JSON.parse(JSON.stringify(base()))), true);
    assert.equal(validate({ ...JSON.parse(JSON.stringify(base())), scenario: {} }), false);
    assert.equal(capabilityMetaSchema.title, "async-exec capability definition");
  });
});

describe("加载：JSON / YAML / 目录", () => {
  const def = base({ description: "示例", rules: ["规则一"], scenarios: { s: { summary: "x", input: { required: ["a"], properties: { a: { type: "string" } } } } } });
  it("JSON 语法错误带行列", () => {
    const msg = errOf(() => parseCapability('{\n  "id": "t",\n  "input": }\n', "json", "cap.json"));
    assert.match(msg, /Cannot parse cap\.json as JSON \(line 3, column \d+\)/);
  });
  it("JSON 错误定位：尾逗号、缺引号、未闭合、非法转义、多余内容各指向正确的行", () => {
    const at = (text: string) => /line (\d+), column (\d+)/.exec(errOf(() => parseCapability(text, "json", "c.json")))!.slice(1).map(Number);
    assert.deepEqual(at('{"a": 1,}'), [1, 9]); // 尾逗号：位置在 }
    assert.deepEqual(at('{\n  "a": 1\n  "b": 2\n}'), [3, 3]); // 缺逗号：位置在第二个键
    assert.deepEqual(at('{\n  a: 1\n}'), [2, 3]); // 键没引号
    assert.deepEqual(at('{"a": [1, 2'), [1, 12]); // 未闭合：位置在末尾
    assert.deepEqual(at('{"a": "x\\qy"}')[0], 1); // 非法转义
    assert.deepEqual(at('{"a": 1} x'), [1, 10]); // 多余内容
    assert.deepEqual(at('{"a": 01}'), [1, 8]); // 前导零
  });
  it("YAML：解析结果与 JSON 等价；语法错误带行列；重复键被拒绝", () => {
    const yaml = `
id: t
input:
  type: object
  properties:
    a: { type: string }
http:
  submit: { method: POST, url: "https://h.example.com/x", body: "{{input}}" }
completion: { mode: sync }
`;
    assert.deepEqual(parseCapability(yaml, "yaml"), base());
    assert.match(errOf(() => parseCapability("id: t\n  bad: [\n", "yaml", "c.yaml")), /Cannot parse c\.yaml as YAML \(line \d+, column \d+\)/);
    assert.match(errOf(() => parseCapability("id: a\nid: b\n", "yaml")), /Cannot parse <string> as YAML/);
  });
  it("顶层必须是对象；不支持的扩展名；读不到文件", () => {
    assert.match(errOf(() => parseCapability("[1,2]", "json", "x.json")), /must be an object/);
    assert.match(errOf(() => parseCapability("- a", "yaml", "x.yaml")), /must be an object/);
    assert.match(errOf(() => loadCapability("x.toml")), /Unsupported capability file/);
    assert.match(errOf(() => loadCapability("/nonexistent/capability.json")), /Cannot read capability file/);
  });
  it("loadCapabilityDir：每个子目录一个能力，按目录名排序，忽略没有定义文件的目录；registerDir / registerFile 可直接注册", () => {
    const { dir, done } = tmp();
    try {
      mkdirSync(join(dir, "b-yaml"));
      mkdirSync(join(dir, "a-json"));
      mkdirSync(join(dir, "empty"));
      writeFileSync(join(dir, "README.md"), "not a dir");
      writeFileSync(join(dir, "a-json", "capability.json"), JSON.stringify({ ...def, id: "a" }));
      writeFileSync(join(dir, "b-yaml", "capability.yaml"), "id: b\ninput: { type: object, properties: { x: { type: string } } }\nhttp: { submit: { method: GET, url: 'https://h.example.com/b' } }\ncompletion: { mode: sync }\n");
      const loaded = loadCapabilityDir(dir);
      assert.deepEqual(loaded.map((l) => l.def.id), ["a", "b"]);
      assert.equal(loaded[0]!.dir, join(dir, "a-json"));
      const ex = new Executor({ store: new SqliteStore(":memory:") });
      const regs = registerDir(ex, dir);
      assert.deepEqual(regs.map((r) => r.id), ["a", "b"]);
      assert.deepEqual(ex.listCapabilities().map((c) => c.address), ["a#s", "b"]);
      assert.equal(registerFile(ex, join(dir, "b-yaml", "capability.yaml")).warnings.length >= 0, true);
    } finally {
      done();
    }
  });
});

describe("规范化导出", () => {
  it("顶层键按固定顺序，x- 键在最后，末尾换行，且稳定", () => {
    const d = base({ "x-z": 1, policy: { concurrency: 2 }, id: "t", status: "stable", description: "d", schemaVersion: 1 });
    const { json, droppedHooks } = exportCapability(d);
    const keys = Object.keys(JSON.parse(json));
    assert.deepEqual(keys, ["schemaVersion", "id", "status", "description", "input", "http", "completion", "policy", "x-z"]);
    assert.ok(json.endsWith("}\n"));
    assert.deepEqual(droppedHooks, []);
    assert.equal(exportCapability(JSON.parse(json)).json, json);
  });
  it("代码钩子不导出，并告诉作者丢了什么", () => {
    const d = base({ hooks: { validate: { description: "校验提示词不含手机号，保护隐私", run: () => [] }, result: { description: "把用量折算成费用写进结果里", run: (r: unknown) => r } } });
    const { json, droppedHooks } = exportCapability(d);
    assert.deepEqual(droppedHooks, ["validate", "result"]);
    assert.equal("hooks" in JSON.parse(json), false);
  });
  it("导出再解析再注册，与原定义语义一致", () => {
    const d = base({ rules: ["r"], scenarios: { s: { input: { required: ["a"], properties: { a: { type: "string" } } }, example: { a: "x" } } } });
    const back = parseCapability(exportCapability(d).json, "json");
    assert.deepEqual(back, JSON.parse(JSON.stringify(d)));
    assert.deepEqual(reg(back).scenarios, ["s"]);
  });
});

describe("证据检查", () => {
  it("相对路径必须存在；http 链接与 #片段处理；越界路径被拒绝", () => {
    const { dir, done } = tmp();
    try {
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, "test", "a.test.ts"), "");
      const d = base({
        verified: { date: "2026-12-01", evidence: ["test/a.test.ts", "test/a.test.ts#some-case", "test/missing.ts", "https://example.com/doc", "../outside.txt"] },
        rules: [{ text: "r", evidence: ["test/also-missing.ts"] }, "纯字符串规则没有证据"],
      });
      const missing = checkEvidence(d, dir);
      assert.equal(missing.length, 3, missing.join("\n"));
      assert.ok(missing.some((m) => /verified\.evidence: "test\/missing\.ts" does not exist/.test(m)));
      assert.ok(missing.some((m) => /rules\[0\]\.evidence: "test\/also-missing\.ts" does not exist/.test(m)));
      assert.ok(missing.some((m) => /"\.\.\/outside\.txt" points outside the repository/.test(m)));
    } finally {
      done();
    }
  });
});

describe("仓库里的能力：与生成物一致、证据真实、JSON 可直接用（漂移检查）", () => {
  // 只有包含 capability.ts 的目录才是能力；capabilities/_shared 之类放的是共享代码
  const dirs = readdirSync(join(ROOT, "capabilities")).filter(
    (n) => statSync(join(ROOT, "capabilities", n)).isDirectory() && existsSync(join(ROOT, "capabilities", n, "capability.ts")),
  );
  it("至少有一个能力目录", () => assert.ok(dirs.length >= 1));
  it("schema/capability.schema.json 与元 Schema 一致", () => {
    assert.equal(readFileSync(join(ROOT, "schema", "capability.schema.json"), "utf8"), renderMetaSchemaJson());
  });
  for (const name of dirs) {
    describe(name, () => {
      const load = async () => (await import(pathToFileURL(join(ROOT, "capabilities", name, "capability.ts")).href)).default as CapabilityDef;
      it("capability.json 是 capability.ts 的规范化导出，没有漂移（改了 TS 要跑 npm run capabilities:build）", async () => {
        assert.equal(readFileSync(join(ROOT, "capabilities", name, "capability.json"), "utf8"), exportCapability(await load()).json);
      });
      it("CAPABILITY.md 与定义一致", async () => {
        assert.equal(readFileSync(join(ROOT, "capabilities", name, "CAPABILITY.md"), "utf8"), renderCapabilityMarkdown(await load()));
      });
      it("capability.json 直接加载即与 TS 定义等价，注册零警告，且可移植", async () => {
        const fromJson = loadCapability(join(ROOT, "capabilities", name, "capability.json"));
        assert.deepEqual(fromJson, JSON.parse(JSON.stringify(await load(), (k, v) => (k === "hooks" ? undefined : v))));
        const r = new Executor({ store: new SqliteStore(":memory:") }).register(fromJson);
        assert.deepEqual(r.warnings, []);
        assert.equal(r.portable, true);
      });
      it("capability.json 能被生成出来的元 Schema 独立校验（外部契约）", () => {
        const ajv = new Ajv({ allErrors: true, strict: false });
        const validate = ajv.compile(JSON.parse(readFileSync(join(ROOT, "schema", "capability.schema.json"), "utf8")));
        const data = JSON.parse(readFileSync(join(ROOT, "capabilities", name, "capability.json"), "utf8"));
        assert.equal(validate(data), true, JSON.stringify(validate.errors?.slice(0, 3)));
      });
      it("verified / rules 里的证据都真实存在", async () => {
        assert.deepEqual(checkEvidence(await load(), ROOT), []);
      });
    });
  }
});
