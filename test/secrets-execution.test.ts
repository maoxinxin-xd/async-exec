import assert from "node:assert/strict";
import { Ajv } from "ajv";
import { afterEach, describe, it } from "node:test";
import { CapabilityError, Executor, createExecutor, exportCapability, parseCapability, renderCapabilityMarkdown, type CapabilityDef, type ExecutorOptions } from "../src/index.js";
import { renderMetaSchemaJson } from "../src/internal.js";
import { SqliteStore } from "../src/sqlite.js";

const sent: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];
let reply: (url: string, method: string) => Response = () => json(200, { ok: true });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), method: String(init?.method), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return reply(String(url), String(init?.method));
};
const live: Executor[] = [];
afterEach(() => {
  while (live.length) live.pop()!.stop();
  sent.length = 0;
  reply = () => json(200, { ok: true });
});
const cap = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "t",
  secrets: { API_KEY: { description: "示例服务的 API Key，在控制台创建" } },
  input: { type: "object", properties: { a: { type: "string" } } },
  http: { submit: { method: "POST", url: "https://h.example.com/x", headers: { Authorization: "Bearer {{secret.API_KEY}}" }, body: "{{input}}" } },
  completion: { mode: "sync" },
  ...over,
});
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
async function run(def: CapabilityDef, params: unknown = {}, opts: Partial<ExecutorOptions> = {}) {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts }, [def]);
  live.push(ex);
  const { taskId } = await ex.submit(def.id, params);
  return (await ex.wait(taskId, { timeoutMs: 4000 }))!;
}

describe("secrets：声明（与 config 对称）", () => {
  it("引用了未声明的密钥 → 拒绝注册，并给出声明写法", () => {
    const msg = errOf(() => reg(cap({ secrets: undefined })));
    assert.match(msg, /http\.submit\.headers\.Authorization: \{\{secret\.API_KEY\}\} is not declared; add it under "secrets"/);
    assert.match(msg, /secrets: \{ API_KEY: \{ description/);
  });
  it("声明了但没用到 → 警告；报告里 secrets 是实际引用的名字", () => {
    const r = reg(cap({ secrets: { API_KEY: {}, UNUSED: { description: "x" } } }));
    assert.ok(r.warnings.some((w) => w.includes("secrets.UNUSED is declared but never referenced")));
    assert.deepEqual(r.secrets, ["API_KEY"]);
  });
  it("声明为可选的密钥：引用时没写 ? 给警告，写了 ? 不警告", () => {
    const opt = (ref: string) => reg(cap({ secrets: { API_KEY: { required: false } }, http: { submit: { method: "POST", url: "https://h.example.com/x", headers: { A: ref }, body: "{{input}}" } } }));
    assert.ok(opt("{{secret.API_KEY}}").warnings.some((w) => /may be absent at runtime: it is declared optional/.test(w)));
    assert.deepEqual(opt("{{secret.API_KEY?}}").warnings, []);
  });
  it("声明本身写错：名字、非对象、未知键（带 did you mean）、类型", () => {
    const bad = (secrets: any) => errOf(() => reg(cap({ secrets })));
    assert.match(bad({ "bad-name": {} }), /secrets\.bad-name: name must match/);
    assert.match(bad({ API_KEY: "x" }), /secrets\.API_KEY must be an object/);
    assert.match(bad({ API_KEY: { descripton: "x" } }), /unknown key "descripton" — did you mean "description"\?/);
    assert.match(bad({ API_KEY: { description: 5 } }), /description must be a string/);
    assert.match(bad({ API_KEY: { required: "yes" } }), /required must be boolean/);
    assert.match(bad("oops"), /secrets must be an object of declarations/);
  });
  it("元 Schema（外部契约）同样约束 secrets 的形状", () => {
    const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(renderMetaSchemaJson()));
    const d = JSON.parse(JSON.stringify(cap()));
    assert.equal(validate(d), true, JSON.stringify(validate.errors?.slice(0, 2)));
    d.secrets.API_KEY.token = "x";
    assert.equal(validate(d), false);
    d.secrets = { "bad-name": {} };
    assert.equal(validate(d), false);
  });
  it("生成的文档有“密钥”一节，且绝不出现值", () => {
    const md = renderCapabilityMarkdown(cap());
    assert.match(md, /## 密钥/);
    assert.match(md, /\| `API_KEY` \| 是 \| 示例服务的 API Key，在控制台创建 \|/);
  });
  it("导出 JSON：secrets 排在 input 之前", () => {
    const keys = Object.keys(JSON.parse(exportCapability(cap({ description: "d" })).json));
    assert.ok(keys.indexOf("secrets") < keys.indexOf("input"));
  });
});

describe("secrets：运行时", () => {
  it("缺密钥 → failed(CONFIG)，报错带上说明与提供方式，不发请求，也不泄露任何值", async () => {
    const t = await run(cap(), {}, { secrets: () => undefined });
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "CONFIG");
    assert.equal(t.error!.nextAction, "ask_user");
    assert.match(t.error!.message, /Secret "API_KEY" is not available \(示例服务的 API Key，在控制台创建\); provide it through the SecretProvider/);
    assert.equal(sent.length, 0);
  });
  it("可选密钥缺失时：整串 {{secret.X?}} 省略整个键；插值里的 ? 变成空串（与模板规范一致）", async () => {
    const def = cap({
      secrets: { API_KEY: { required: false } },
      http: { submit: { method: "POST", url: "https://h.example.com/x", headers: { Authorization: "{{secret.API_KEY?}}", "X-Prefixed": "Bearer {{secret.API_KEY?}}", "X-Static": "1" }, body: "{{input}}" } },
    });
    assert.equal((await run(def, {}, { secrets: () => undefined })).status, "succeeded");
    assert.equal("Authorization" in sent[0]!.headers, false); // 整串可选 → 省略整个键
    assert.equal(sent[0]!.headers["X-Prefixed"], "Bearer "); // 插值 → 空串
    assert.equal(sent[0]!.headers["X-Static"], "1");
  });
});

describe("verifySecrets：启动时检查密钥是否齐全（只报名字，从不返回值）", () => {
  const exec = async (opts: Partial<ExecutorOptions>, defs: CapabilityDef[] = [cap()]) => {
    const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts }, defs);
    live.push(ex);
    return ex;
  };
  it("齐全 → ok；缺失 → 列出 能力 / 密钥名 / 说明", async () => {
    assert.deepEqual(await (await exec({ secrets: () => "real-secret-value" })).verifySecrets(), { ok: true, missing: [] });
    assert.deepEqual(await (await exec({ secrets: () => undefined })).verifySecrets(), {
      ok: false,
      missing: [{ capabilityId: "t", secret: "API_KEY", description: "示例服务的 API Key，在控制台创建" }],
    });
  });
  it("空字符串视为缺失；可选密钥不检查；同名密钥只向 provider 查一次；支持异步 provider", async () => {
    let calls = 0;
    const defs = [cap({ id: "a" }), cap({ id: "b" }), cap({ id: "c", secrets: { OPT: { required: false } }, http: { submit: { method: "GET", url: "https://h.example.com/c", headers: { A: "{{secret.OPT?}}" } } } })];
    const ex = await exec({ secrets: async (n) => (calls++, n === "API_KEY" ? "" : undefined) }, defs);
    const r = await ex.verifySecrets();
    assert.equal(r.ok, false);
    assert.deepEqual(r.missing.map((m) => `${m.capabilityId}:${m.secret}`), ["a:API_KEY", "b:API_KEY"]);
    assert.equal(calls, 1); // API_KEY 只查一次；OPT 是可选，不查
  });
  it("结果里绝不含密钥的值", async () => {
    const ex = await exec({ secrets: () => "super-secret-value-1234" });
    assert.ok(!JSON.stringify(await ex.verifySecrets()).includes("super-secret-value-1234"));
  });
});

describe("execution：权威写法，http 是它的简写", () => {
  const asExecution = (d: CapabilityDef): CapabilityDef => {
    const { http, ...rest } = d;
    return { ...rest, execution: { driver: "http", ...http! } };
  };
  it("两种写法行为完全一致：同样的请求、同样的结果", async () => {
    const t1 = await run(cap(), { a: "hi" }, { secrets: () => "k-1234567" });
    const r1 = sent.splice(0);
    const t2 = await run(asExecution(cap()), { a: "hi" }, { secrets: () => "k-1234567" });
    const r2 = sent.splice(0);
    assert.deepEqual(r1, r2);
    assert.deepEqual(t1.result, t2.result);
    assert.equal(t1.status, "succeeded");
  });
  it("driver 可省略（缺省 http）；显式写 http 也行", () => {
    const { driver: _d, ...noDriver } = asExecution(cap()).execution as Record<string, unknown>;
    reg({ ...asExecution(cap()), execution: noDriver as CapabilityDef["execution"] });
    reg(asExecution(cap()));
  });
  it("两个都写 / 都不写 / 不支持的 driver → 拒绝，提示清楚", () => {
    assert.match(errOf(() => reg({ ...asExecution(cap()), http: cap().http })), /use either "execution" or its shorthand "http", not both/);
    const { http: _h, ...none } = cap();
    assert.match(errOf(() => reg(none as CapabilityDef)), /"execution" is required \(or its shorthand "http"\)/);
    assert.match(errOf(() => reg({ ...asExecution(cap()), execution: { driver: "cli", submit: cap().http!.submit } as any })), /execution\.driver "cli" is not supported \(available: http, cindy-media\)/);
  });
  it("报错里的位置跟着作者写的键走：execution.… 或 http.…", () => {
    const badUrl = (d: CapabilityDef) => errOf(() => reg(d));
    const h = cap({ http: { submit: { method: "POST", url: "ftp://x.example.com", headers: { A: "{{secret.API_KEY}}" } } } });
    assert.match(badUrl(h), /http\.submit\.url must start with http/);
    assert.match(badUrl(asExecution(h)), /execution\.submit\.url must start with http/);
    assert.match(errOf(() => reg({ ...asExecution(cap()), execution: { driver: "http", submit: { method: "POST", url: "https://h.example.com/x", headers: { A: "{{secret.API_KEY}}", B: "{{remoteId}}" } } } })), /execution\.submit\.headers\.B: \{\{remoteId\}\} is only available in poll and cancel/);
  });
  it("轮询与取消在 execution 写法下同样工作", async () => {
    const poll: CapabilityDef = asExecution(cap({
      http: {
        submit: { method: "POST", url: "https://h.example.com/jobs", headers: { A: "{{secret.API_KEY}}" }, body: {} },
        poll: { method: "GET", url: "https://h.example.com/jobs/{{remoteId}}", intervalMs: 5, backoff: 1, maxIntervalMs: 5 },
        cancel: { method: "DELETE", url: "https://h.example.com/jobs/{{remoteId}}" },
      },
      completion: { mode: "poll", remoteId: "$.id", status: { path: "$.s", map: { run: "running", done: "succeeded" } }, result: "$.out" },
    }));
    let polls = 0;
    reply = (u) => (u.endsWith("/jobs") ? json(200, { id: "J9" }) : ++polls < 3 ? json(200, { s: "run" }) : json(200, { s: "done", out: { ok: true } }));
    const t = await run(poll, {}, { secrets: () => "k-1234567" });
    assert.equal(t.status, "succeeded");
    assert.deepEqual(t.result, { ok: true });
    assert.ok(sent.some((s) => s.method === "GET" && s.url.endsWith("/jobs/J9")));
  });
  it("元 Schema（外部契约）：execution 与 http 都合法，二者同时出现不合法；driver 只能是 http", () => {
    const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(renderMetaSchemaJson()));
    const base = JSON.parse(JSON.stringify(cap()));
    assert.equal(validate(base), true);
    const ex = asExecution(JSON.parse(JSON.stringify(cap())));
    assert.equal(validate(ex), true, JSON.stringify(validate.errors?.slice(0, 2)));
    assert.equal(validate({ ...ex, http: base.http }), false);
    assert.equal(validate({ ...ex, execution: { ...ex.execution, driver: "grpc" } }), false);
  });
  it("YAML 里也能写 execution", () => {
    const d = parseCapability(`id: t\nsecrets: { K: {} }\ninput: { type: object }\nexecution:\n  driver: http\n  submit: { method: GET, url: "https://h.example.com/x", headers: { A: "{{secret.K}}" } }\ncompletion: { mode: sync }\n`, "yaml");
    assert.deepEqual(reg(d).secrets, ["K"]);
  });
  it("导出 JSON：execution 排在 completion 之前", () => {
    const keys = Object.keys(JSON.parse(exportCapability(asExecution(cap())).json));
    assert.ok(keys.indexOf("execution") < keys.indexOf("completion"));
  });
});
