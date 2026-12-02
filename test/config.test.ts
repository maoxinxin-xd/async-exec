import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CapabilityError, Executor, createExecutor, envConfig, loadCapability, TemplateSyntaxError, type CapabilityDef, type ExecutorOptions } from "../src/index.js";
import { parseTemplateString } from "../src/internal.js";
import { SqliteStore } from "../src/sqlite.js";

// 样例能力：BASE_URL 有缺省值和格式约束（test/fixtures/capabilities/report.export）
const reportExport = loadCapability(fileURLToPath(new URL("./fixtures/capabilities/report.export/capability.json", import.meta.url)));

const sent: Array<{ url: string; body: any; headers: any }> = [];
const fakeFetch: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers });
  return new Response(JSON.stringify({ data: [{ url: "https://cdn.example/a.png" }] }), { status: 200, headers: { "content-type": "application/json" } });
};
const live: Executor[] = [];
afterEach(() => {
  while (live.length) live.pop()!.stop();
  sent.length = 0;
});
const base = (over: Partial<CapabilityDef> = {}): CapabilityDef => ({
  id: "c",
  config: { BASE_URL: { default: "https://api.example.com" } },
  input: { type: "object", properties: { n: { type: "integer" } } },
  http: { submit: { method: "POST", url: "{{config.BASE_URL}}/v1/gen", body: "{{input}}" } },
  completion: { mode: "sync" },
  ...over,
});
const mkExec = (opts: Partial<ExecutorOptions> = {}) => new Executor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts });
async function run(def: CapabilityDef, opts: Partial<ExecutorOptions> = {}, params: unknown = {}) {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, ...opts }, [def]);
  live.push(ex);
  const { taskId } = await ex.submit(def.id, params);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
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

describe("config：语法", () => {
  it("接受 {{config.NAME}} 与可选形式", () => {
    parseTemplateString("{{config.BASE_URL}}/x");
    parseTemplateString("{{ config.A_1? }}");
  });
  for (const [src, re] of [
    ["{{config}}", /config reference must look like/],
    ["{{config.a.b}}", /config reference must look like/],
    ["{{config.1a}}", /config reference must look like/],
    ["{{config.A-B}}", /config reference must look like/],
    ["{{Config.A}}", /Unknown template variable/],
  ] as Array<[string, RegExp]>) {
    it(`拒绝 ${src}`, () => assert.throws(() => parseTemplateString(src), (e: unknown) => e instanceof TemplateSyntaxError && re.test((e as Error).message)));
  }
});

describe("config：取值与优先级", () => {
  it("缺省用 Schema 声明的 default", async () => {
    const t = await run(base());
    assert.equal(t.status, "succeeded");
    assert.equal(sent[0]!.url, "https://api.example.com/v1/gen");
  });
  it("全局 config 覆盖 default；capabilityConfig 覆盖全局", async () => {
    await run(base(), { config: { BASE_URL: "https://global.example.com" } });
    assert.equal(sent.pop()!.url, "https://global.example.com/v1/gen");
    await run(base(), { config: { BASE_URL: "https://global.example.com" }, capabilityConfig: { c: { BASE_URL: "https://cap.example.com" } } });
    assert.equal(sent.pop()!.url, "https://cap.example.com/v1/gen");
    // 其他能力的 capabilityConfig 不影响本能力
    await run(base(), { capabilityConfig: { other: { BASE_URL: "https://nope.example.com" } } });
    assert.equal(sent.pop()!.url, "https://api.example.com/v1/gen");
  });
  it("URL 里的配置值原样插入，不做 URL 编码；入参仍编码", async () => {
    const def = base({
      input: { type: "object", properties: { id: { type: "string" } } },
      http: { submit: { method: "POST", url: "{{config.BASE_URL}}/items/{{input.id}}", body: "{{input}}" } },
    });
    await run(def, { config: { BASE_URL: "https://h.example.com:8443/prefix" } }, { id: "a b/c" });
    assert.equal(sent[0]!.url, "https://h.example.com:8443/prefix/items/a%20b%2Fc");
  });
  it("整串引用保留类型（number/boolean），可用于请求头与请求体", async () => {
    const def = base({
      config: { LIMIT: { type: "number", default: 5 }, FAST: { type: "boolean", default: false }, REGION: { default: "cn" } },
      http: { submit: { method: "POST", url: "https://h.example.com/x", headers: { "X-Region": "{{config.REGION}}" }, body: { limit: "{{config.LIMIT}}", fast: "{{config.FAST}}", tag: "r-{{config.REGION}}" } } },
    });
    await run(def, { config: { LIMIT: "12", FAST: "true" } }); // 环境变量里都是字符串
    assert.deepEqual(sent[0]!.body, { limit: 12, fast: true, tag: "r-cn" });
    assert.equal((sent[0]!.headers as any)["X-Region"], "cn");
  });
  it("可选配置缺失时省略该键", async () => {
    const def = base({
      config: { BASE_URL: { default: "https://api.example.com" }, TAG: { required: false } },
      http: { submit: { method: "POST", url: "{{config.BASE_URL}}/x", body: { tag: "{{config.TAG?}}", n: 1 } } },
    });
    await run(def);
    assert.deepEqual(sent.pop()!.body, { n: 1 });
    await run(def, { config: { TAG: "t1" } });
    assert.deepEqual(sent.pop()!.body, { n: 1, tag: "t1" });
  });
  it("envConfig 只取指定前缀并去掉前缀", () => {
    assert.deepEqual(envConfig("APP_", { APP_BASE_URL: "u", APP_X: "1", OTHER: "no", APP_: "empty-name", APP_Z: undefined }), { BASE_URL: "u", X: "1" });
  });
});

describe("config：注册时校验", () => {
  it("引用了未声明的配置 → 拒绝，并给出声明写法", () => {
    const msg = errOf(() => mkExec().register(base({ config: undefined })));
    assert.match(msg, /http\.submit\.url: \{\{config\.BASE_URL\}\} is not declared/);
    assert.match(msg, /config: \{ BASE_URL/);
  });
  it("必填配置（无 default）没提供 → 拒绝，并说明怎么提供", () => {
    const def = base({ config: { BASE_URL: { description: "网关根地址" } } });
    const msg = errOf(() => mkExec().register(def));
    assert.match(msg, /config "BASE_URL" is required but was not provided/);
    assert.match(msg, /网关根地址/);
    mkExec({ config: { BASE_URL: "https://x.example.com" } }).register(def); // 提供后通过
  });
  it("required:false 的无默认配置可以不提供", () => {
    const def = base({ config: { BASE_URL: { default: "https://a.example.com" }, T: { required: false } }, http: { submit: { method: "POST", url: "{{config.BASE_URL}}", body: { t: "{{config.T?}}" } } } });
    mkExec().register(def);
  });
  it("类型 / pattern / enum 不符 → 拒绝", () => {
    const def = base({ config: { BASE_URL: { default: "https://a.example.com", pattern: "^https://" }, N: { type: "number", default: 1 }, E: { enum: ["a", "b"], default: "a" } }, http: { submit: { method: "POST", url: "{{config.BASE_URL}}", body: { n: "{{config.N}}", e: "{{config.E}}" } } } });
    assert.match(errOf(() => mkExec({ config: { BASE_URL: "http://insecure.example.com" } }).register(def)), /BASE_URL.*does not match pattern/);
    assert.match(errOf(() => mkExec({ config: { N: "abc" } }).register(def)), /config "N": expected a number/);
    assert.match(errOf(() => mkExec({ config: { N: "" } }).register(def)), /config "N": expected a number/);
    assert.match(errOf(() => mkExec({ config: { E: "c" } }).register(def)), /config "E".*is not one of/);
    const b = base({ config: { B: { type: "boolean", default: true } }, http: { submit: { method: "POST", url: "https://h.example.com", body: { b: "{{config.B}}" } } } });
    assert.match(errOf(() => mkExec({ config: { B: "yes" } }).register(b)), /expected a boolean/);
  });
  it("声明本身写错 → 拒绝（default 类型、非法 pattern、非法名字、enum 为空）", () => {
    const bad = (config: any) => errOf(() => mkExec().register(base({ config })));
    assert.match(bad({ BASE_URL: { type: "number", default: "x" } }), /config\.BASE_URL\.default: expected a number/);
    assert.match(bad({ BASE_URL: { default: "a", pattern: "(" } }), /pattern is not a valid regular expression/);
    assert.match(bad({ BASE_URL: { type: "number", pattern: "x" } }), /pattern only applies to type "string"/);
    assert.match(bad({ "bad-name": { default: "a" } }), /name must match/);
    assert.match(bad({ BASE_URL: { enum: [] } }), /enum must be a non-empty array/);
    assert.match(bad({ BASE_URL: { type: "date" } }), /type must be string\|number\|boolean/);
    assert.match(bad({ BASE_URL: "x" }), /must be an object/);
  });
  it("警告：声明了没用到；可选且无默认却没写 ?", () => {
    const r = mkExec().register(base({ config: { BASE_URL: { default: "https://a.example.com" }, UNUSED: { default: "x" }, OPT: { required: false } }, http: { submit: { method: "POST", url: "{{config.BASE_URL}}", body: { o: "{{config.OPT}}" } } } }));
    assert.ok(r.warnings.some((w) => w.includes("config.UNUSED is declared but never referenced")));
    assert.ok(r.warnings.some((w) => w.includes("{{config.OPT}}") && w.includes("may be absent")));
    assert.deepEqual(r.config, ["BASE_URL", "OPT"]);
  });
  it("URL 以单个 {{config.X}} 开头可通过 http(s) 前缀检查；字面非 http 仍拒绝", () => {
    mkExec().register(base());
    assert.match(errOf(() => mkExec().register(base({ http: { submit: { method: "POST", url: "ftp://x.example.com/{{config.BASE_URL}}", body: "{{input}}" } } }))), /must start with http/);
  });
});

describe("config：运行时与快照", () => {
  it("配置在发请求时从运行中的 executor 读取：重启换 base URL，在途任务随之生效", async () => {
    const { tmpDb } = await import("./helpers.js");
    const db = tmpDb();
    try {
      const pollDef: CapabilityDef = {
        id: "p",
        config: { BASE_URL: { default: "https://old.example.com" } },
        input: { type: "object", properties: {} },
        http: {
          submit: { method: "POST", url: "{{config.BASE_URL}}/jobs", body: {} },
          poll: { method: "GET", url: "{{config.BASE_URL}}/jobs/{{remoteId}}", intervalMs: 30, backoff: 1, maxIntervalMs: 30 },
        },
        completion: { mode: "poll", remoteId: "$.id", status: { path: "$.s", map: { run: "running", done: "succeeded" } }, result: "$.out" },
      };
      const urls: string[] = [];
      let polls = 0;
      const f: typeof fetch = async (u, init) => {
        urls.push(`${init?.method} ${u}`);
        const body = String(u).endsWith("/jobs") ? { id: "J1" } : ++polls < 2 ? { s: "run" } : { s: "done", out: { ok: true } };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      };
      const s1 = new SqliteStore(db.path);
      const ex1 = await createExecutor({ store: s1, fetch: f }, [pollDef]);
      const { taskId } = await ex1.submit("p", {});
      const start = Date.now();
      while ((await ex1.get(taskId))!.status !== "running") {
        if (Date.now() - start > 3000) assert.fail("never running");
        await new Promise((r) => setTimeout(r, 5));
      }
      ex1.stop();
      s1.close();
      // 重启：运维把 base URL 换了
      const s2 = new SqliteStore(db.path);
      const ex2 = await createExecutor({ store: s2, fetch: f, config: { BASE_URL: "https://new.example.com" } }, [pollDef]);
      live.push(ex2);
      const t = (await ex2.wait(taskId, { timeoutMs: 4000 }))!;
      assert.equal(t.status, "succeeded");
      assert.ok(urls[0]!.startsWith("POST https://old.example.com/jobs"));
      assert.ok(urls.slice(1).some((u) => u === "GET https://new.example.com/jobs/J1"), urls.join("\n"));
      s2.close();
    } finally {
      db.cleanup();
    }
  });

  it("快照引用了当前不可用的配置（绕过注册）→ failed(CONFIG)，不发请求", async () => {
    const store = new SqliteStore(":memory:");
    const ex = await createExecutor({ store, fetch: fakeFetch });
    store.insert({
      id: "00000000-0000-7000-8000-0000000000aa", capabilityId: "c", capabilityVersion: "1",
      capabilitySnapshot: base({ config: { BASE_URL: { required: true } } }), // 没有 default，也没提供
      status: "pending", submitting: false, input: {}, submitAttempts: 0, pollCount: 0, pollFailures: 0, createdAt: 1, updatedAt: 1,
    });
    ex.stop();
    const ex2 = await createExecutor({ store, fetch: fakeFetch });
    live.push(ex2);
    const t = (await ex2.wait("00000000-0000-7000-8000-0000000000aa", { timeoutMs: 3000 }))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "CONFIG");
    assert.match(t.error!.message, /Missing value for \{\{config\.BASE_URL\}\}/);
    assert.equal(sent.length, 0);
  });
});

describe("config：样例能力 report.export 的 BASE_URL", () => {
  const submitOnce = async (opts: Partial<ExecutorOptions>) => {
    const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, secrets: () => "fake-key-for-tests-0001", ...opts }, [reportExport]);
    live.push(ex);
    await ex.submit("report.export#table", { report_id: "r1" });
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise((r) => setTimeout(r, 5));
    ex.stop();
  };
  it("缺省用定义里的地址", async () => {
    await submitOnce({});
    assert.equal(sent[0]!.url, "https://reports.example.com/api/exports");
  });
  it("可覆盖为测试环境，路径保持不变", async () => {
    await submitOnce({ config: { BASE_URL: "https://staging.example.com" } });
    assert.equal(sent[0]!.url, "https://staging.example.com/exports");
    sent.length = 0;
    await submitOnce({ config: { BASE_URL: "http://127.0.0.1:8080/gw" } });
    assert.equal(sent[0]!.url, "http://127.0.0.1:8080/gw/exports");
  });
  it("格式不对在注册时就拒绝：结尾斜杠、查询串、非 http、含空白", () => {
    for (const bad of ["https://h.example.com/", "https://h.example.com?x=1", "ftp://h.example.com", "h.example.com", "https://h .example.com", ""]) {
      const msg = errOf(() => mkExec({ config: { BASE_URL: bad } }).register(reportExport));
      assert.match(msg, /BASE_URL/, `should reject ${JSON.stringify(bad)}`);
    }
  });
});
