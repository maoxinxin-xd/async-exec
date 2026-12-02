import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { CapabilityError, Executor, createExecutor, renderCapabilityMarkdown, type CapabilityDef, type ErrorRule, type ExecutorOptions } from "../src/index.js";
import { defaultNextAction, matchErrorRule, normalizeRules } from "../src/internal.js";
import { SqliteStore } from "../src/sqlite.js";

const sent: Array<{ url: string; method: string }> = [];
let reply: (url: string, method: string) => Response = () => json(200, { ok: true });
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const fakeFetch: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), method: String(init?.method) });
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
  secrets: { K: {} },
  input: { type: "object", properties: { a: { type: "string" } } },
  http: { submit: { method: "POST", url: "https://h.example.com/x", headers: { Authorization: "Bearer {{secret.K}}" }, body: "{{input}}" } },
  completion: { mode: "sync" },
  policy: { submitTimeoutMs: 1000, retryBaseMs: 1, retryMaxMs: 2, maxSubmitAttempts: 2 },
  ...over,
});
async function run(def: CapabilityDef, params: unknown = {}, address = def.id, opts: Partial<ExecutorOptions> = {}) {
  const ex = await createExecutor({ store: new SqliteStore(":memory:"), fetch: fakeFetch, secrets: () => "secret-key-0001", ...opts }, [def]);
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

describe("每个错误都带默认 nextAction", () => {
  it("映射表", () => {
    const m = { VALIDATION: "fix_input", UPSTREAM_REJECTED: "fix_input", RATE_LIMIT: "wait", UPSTREAM_ERROR: "retry", NETWORK: "retry", TIMEOUT: "retry", CONFIG: "ask_user", AUTH: "ask_user", OUTCOME_UNKNOWN: "ask_user", REMOTE_TASK_FAILED: "ask_user", RESULT_INVALID: "abort", ARTIFACT_ERROR: "abort" } as const;
    for (const [code, a] of Object.entries(m)) assert.equal(defaultNextAction(code as never), a, code);
  });
  it("运行时：校验失败 / 401 / 4xx / 429 耗尽 / 5xx 结果不明 / 缺密钥 / 响应结构不对", async () => {
    assert.equal((await run(cap(), { zzz: 1 })).error!.nextAction, "fix_input");
    reply = () => json(401, { e: 1 });
    assert.equal((await run(cap())).error!.nextAction, "ask_user");
    reply = () => json(400, { e: 1 });
    assert.equal((await run(cap())).error!.nextAction, "fix_input");
    reply = () => json(429, {}, { "retry-after": "0" });
    const t429 = await run(cap());
    assert.equal(t429.error!.code, "RATE_LIMIT");
    assert.equal(t429.error!.nextAction, "wait");
    reply = () => json(500, {});
    const t500 = await run(cap());
    assert.equal(t500.status, "unknown");
    assert.equal(t500.error!.nextAction, "ask_user");
    const noKey = await run(cap(), {}, "t", { secrets: () => undefined });
    assert.equal(noKey.error!.code, "CONFIG");
    assert.equal(noKey.error!.nextAction, "ask_user");
    reply = () => json(200, { nothing: 1 });
    const bad = await run(cap({ output: { type: "object", required: ["data"] } }));
    assert.equal(bad.error!.code, "RESULT_INVALID");
    assert.equal(bad.error!.nextAction, "abort");
  });
});

describe("错误目录：匹配与注释", () => {
  const rules: ErrorRule[] = [
    { id: "r-layers", match: { status: 400, contains: "COULD NOT be processed" }, scenarios: ["layers"], hint: "换一张图再试", nextAction: "retry", retryable: true },
    { id: "r-code", match: { status: 400, json: { path: "$.error.code", equals: "InvalidParameter" } }, hint: "参数有误", nextAction: "fix_input" },
    { id: "r-regex", match: { regex: "quota (exceeded|exhausted)" }, hint: "额度用完", nextAction: "ask_user", retryable: false },
    { id: "r-status-list", match: { status: [401, 403] }, hint: "密钥有问题" },
    { id: "r-any-400", match: { status: 400 }, hint: "其他 400" },
  ];
  const flat = rules.filter((r) => !r.scenarios); // 无场景的能力里不能写 scenarios
  it("命中后补 hint / rule / nextAction / retryable；code、状态、acceptedByUpstream 不变", async () => {
    reply = () => json(400, { error: { code: "InvalidParameter", message: "bad" } });
    const t = await run(cap({ errors: flat }));
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "UPSTREAM_REJECTED"); // 没改
    assert.equal(t.error!.acceptedByUpstream, false);
    assert.equal(t.error!.hint, "参数有误");
    assert.equal(t.error!.rule, "r-code");
    assert.equal(t.error!.nextAction, "fix_input");
    assert.equal(sent.length, 1); // 不影响重试
  });
  it("按声明顺序，第一个命中的生效；条件是 AND", async () => {
    reply = () => json(400, { error: { code: "Other" } });
    assert.equal((await run(cap({ errors: flat }))).error!.rule, "r-any-400"); // r-code 的 json 条件不满足，往后找
    reply = () => json(403, {});
    assert.equal((await run(cap({ errors: flat }))).error!.hint, "密钥有问题"); // 状态列表；没写 id 的条目也能命中
    reply = () => json(404, {});
    assert.equal((await run(cap({ errors: flat }))).error!.hint, undefined); // 都不满足 → 不加任何东西
  });
  it("contains 不区分大小写；regex 匹配响应体文本", async () => {
    reply = () => json(400, { msg: "The image could not be processed for layer decomposition" });
    assert.equal((await run(cap({ errors: rules, scenarios: layersOnly(), input: sharedInput() }), { image: "x" }, "t#layers")).error!.rule, "r-layers");
    reply = () => json(429, { msg: "quota exceeded for today" });
    const t = await run(cap({ errors: flat }));
    assert.equal(t.error!.rule, "r-regex");
    assert.equal(t.error!.retryable, false);
  });
  it("场景限定：只对指定场景生效", async () => {
    reply = () => json(400, { msg: "could not be processed" });
    const def = cap({ errors: rules, input: sharedInput(), scenarios: { ...layersOnly(), generate: { input: { properties: { image: { type: "string" } } } } } });
    assert.equal((await run(def, { image: "x" }, "t#layers")).error!.rule, "r-layers");
    assert.equal((await run(def, { image: "x" }, "t#generate")).error!.rule, "r-any-400"); // r-layers 只属于 layers
  });
  it("目录只注释、不改行为：规则说 abort，SDK 仍按 policy 重试 429", async () => {
    reply = () => json(429, {}, { "retry-after": "0" });
    const t = await run(cap({ errors: [{ id: "x", match: { status: 429 }, hint: "别试了", nextAction: "abort", retryable: false }] }));
    assert.equal(sent.length, 2); // maxSubmitAttempts: 2，照常重试
    assert.equal(t.error!.code, "RATE_LIMIT");
    assert.equal(t.error!.nextAction, "abort");
    assert.equal(t.error!.retryable, false);
  });
  it("结果不明（OUTCOME_UNKNOWN）只接受 hint：不能改成可重试，更不会重发（防止重复计费）", async () => {
    reply = () => json(500, { e: 1 });
    const t = await run(cap({ errors: [{ id: "five", match: { status: 500 }, hint: "先核对用量", nextAction: "retry", retryable: true }] }));
    assert.equal(t.status, "unknown");
    assert.equal(t.error!.code, "OUTCOME_UNKNOWN");
    assert.equal(t.error!.hint, "先核对用量");
    assert.equal(t.error!.nextAction, "ask_user"); // 没被改成 retry
    assert.equal(t.error!.retryable, false); // 没被改成 true
    assert.equal(sent.length, 1);
  });
  it("轮询阶段：非 2xx 与远端任务失败同样被注释", async () => {
    const poll = (errors: ErrorRule[]): CapabilityDef => cap({
      http: { submit: { method: "POST", url: "https://h.example.com/jobs", body: {} }, poll: { method: "GET", url: "https://h.example.com/jobs/{{remoteId}}", intervalMs: 5, backoff: 1, maxIntervalMs: 5 } },
      completion: { mode: "poll", remoteId: "$.id", status: { path: "$.s", map: { run: "running", done: "succeeded", err: "failed" } }, error: "$.why" },
      errors,
    });
    reply = (u) => (u.endsWith("/jobs") ? json(200, { id: "J" }) : json(404, { m: "gone" }));
    let t = await run(poll([{ id: "gone", match: { status: 404 }, hint: "远端任务不见了", nextAction: "retry" }]));
    assert.equal(t.error!.code, "UPSTREAM_REJECTED");
    assert.equal(t.error!.rule, "gone");
    assert.equal(t.error!.nextAction, "retry");
    reply = (u) => (u.endsWith("/jobs") ? json(200, { id: "J" }) : json(200, { s: "err", why: "model exploded", reason: "OOM" }));
    t = await run(poll([{ id: "oom", match: { json: { path: "$.reason", equals: "OOM" } }, hint: "显存不足，换小一点的尺寸", nextAction: "fix_input" }]));
    assert.equal(t.error!.code, "REMOTE_TASK_FAILED");
    assert.equal(t.error!.message, "model exploded");
    assert.equal(t.error!.rule, "oom");
    assert.equal(t.error!.nextAction, "fix_input");
  });
  it("匹配用的是脱敏后的响应体：响应里回显的密钥不会被拿来匹配", async () => {
    reply = () => json(400, { echo: "secret-key-0001" });
    const t = await run(cap({ errors: [{ match: { contains: "secret-key-0001" }, hint: "不该命中" }, { id: "ok", match: { contains: "***" }, hint: "命中打码后的文本" }] }));
    assert.equal(t.error!.rule, "ok");
    assert.ok(!JSON.stringify(t).includes("secret-key-0001"));
  });
  it("matchErrorRule 纯函数：没有条目 / 没有上下文", () => {
    assert.equal(matchErrorRule(undefined, { status: 400 }), undefined);
    assert.equal(matchErrorRule([{ match: { status: 400 }, hint: "h" }], {}), undefined);
  });
});

function sharedInput() {
  return { type: "object", properties: { a: { type: "string" } } } as CapabilityDef["input"];
}
function layersOnly(): NonNullable<CapabilityDef["scenarios"]> {
  return { layers: { input: { required: ["image"], properties: { image: { type: "string" } } } } };
}

describe("错误目录与规则：注册期校验", () => {
  const bad = (patch: Partial<CapabilityDef>) => errOf(() => reg(cap(patch)));
  it("错误条目：缺 hint / match 为空 / 未知键 / 非法 status / 非法 regex / 非法 json 条件 / nextAction / 重复 id", () => {
    const msg = bad({
      errors: [
        { match: { status: 400 } } as any,
        { match: {} as any, hint: "x" },
        { match: { status: 99 }, hint: "x" },
        { match: { status: 700 }, hint: "x" },
        { match: { regex: "(" }, hint: "x" },
        { match: { json: { path: "data", equals: 1 } }, hint: "x" },
        { match: { json: { path: "$.a", equals: {} as any } }, hint: "x" },
        { match: { status: 400 }, hint: "x", nextAction: "panic" as any },
        { id: "d", match: { status: 400 }, hint: "x" },
        { id: "d", match: { status: 400 }, hint: "x" },
        { match: { status: 400, weird: 1 } as any, hint: "x" },
        { match: { status: 400 }, hint: "x", retryable: "yes" as any },
      ],
    });
    assert.match(msg, /errors\[0\]\.hint is required/);
    assert.match(msg, /errors\[1\]\.match needs at least one condition/);
    assert.match(msg, /errors\[2\]\.match\.status must be an HTTP status code/);
    assert.match(msg, /errors\[3\]\.match\.status must be an HTTP status code/);
    assert.match(msg, /errors\[4\]\.match\.regex is not a valid regular expression/);
    assert.match(msg, /errors\[5\]\.match\.json\.path: "data" is not a supported path/);
    assert.match(msg, /errors\[6\]\.match\.json\.equals must be a string, number or boolean/);
    assert.match(msg, /errors\[7\]\.nextAction must be one of fix_input, retry, wait, ask_user, abort/);
    assert.match(msg, /errors\[9\]\.id: duplicate id "d"/);
    assert.match(msg, /errors\[10\]\.match: unknown key "weird"/);
    assert.match(msg, /errors\[11\]\.retryable must be boolean/);
  });
  it("错误条目的 scenarios 必须真实存在；没有场景的能力不能写 scenarios", () => {
    assert.match(bad({ errors: [{ match: { status: 400 }, hint: "x", scenarios: ["nope"] }] }), /errors\[0\]\.scenarios: this capability has no scenarios/);
    assert.match(errOf(() => reg(cap({ input: sharedInput(), scenarios: layersOnly(), errors: [{ match: { status: 400 }, hint: "x", scenarios: ["ghost"] }] }))), /errors\[0\]\.scenarios: "ghost" is not a scenario \(available: layers\)/);
  });
  it("规则：缺 text / 未知键 / enforcedBy / verified 日期 / 证据格式", () => {
    const msg = bad({
      rules: [
        { text: "" } as any,
        { text: "x", enforce: "sdk" } as any,
        { text: "x", enforcedBy: "me" as any },
        { text: "x", verified: "2026-13-40" },
        { text: "x", verified: "yesterday" },
        { text: "x", evidence: [""] },
        "  ",
        5 as any,
      ],
    });
    assert.match(msg, /rules\[0\]\.text is required/);
    assert.match(msg, /rules\[1\]: unknown key "enforce" — did you mean "enforcedBy"\?/);
    assert.match(msg, /rules\[2\]\.enforcedBy must be one of sdk, gateway, upstream, none/);
    assert.match(msg, /rules\[3\]\.verified must be a valid date YYYY-MM-DD/);
    assert.match(msg, /rules\[4\]\.verified must be a valid date/);
    assert.match(msg, /rules\[5\]\.evidence must be an array of non-empty strings/);
    assert.match(msg, /rules\[6\] must not be empty/);
    assert.match(msg, /rules\[7\] must be a string or an object/);
  });
  it("规则的 fields 必须是场景里真实存在的字段（改名/删除会被抓到）；可以引用场景的固定值", () => {
    const sc: CapabilityDef["scenarios"] = {
      gen: { input: { required: ["prompt"], properties: { prompt: { type: "string" } } } },
      lay: { fixed: { layer: true }, input: { required: ["image"], properties: { image: { type: "string" } } } },
    };
    const d = (rules: CapabilityDef["rules"]) => cap({ input: sharedInput(), scenarios: sc, rules });
    reg(d([{ text: "x", fields: ["prompt", "image", "layer", "a"] }])); // a 是共享字段
    assert.match(errOf(() => reg(d([{ text: "x", fields: ["promt"] }]))), /rules\[0\]\.fields: "promt" is not an input field of any scenario \(renamed or removed\?/);
    // 指定了 scenarios 时，字段必须属于这些场景
    assert.match(errOf(() => reg(d([{ text: "x", scenarios: ["gen"], fields: ["image"] }]))), /"image" is not an input field of scenario gen/);
    reg(d([{ text: "x", scenarios: ["lay"], fields: ["image"] }]));
    assert.match(errOf(() => reg(d([{ text: "x", scenarios: ["ghost"] }]))), /rules\[0\]\.scenarios: "ghost" is not a scenario/);
    assert.match(errOf(() => reg(d([{ text: "x", fields: [] }]))), /rules\[0\]\.fields must be a non-empty array/);
  });
  it("无场景的能力：fields 对照 input；写了 scenarios 会报错", () => {
    reg(cap({ rules: [{ text: "x", fields: ["a"] }] }));
    assert.match(bad({ rules: [{ text: "x", fields: ["b"] }] }), /"b" is not an input field of any scenario/);
    assert.match(bad({ rules: [{ text: "x", scenarios: ["s"] }] }), /rules\[0\]\.scenarios: this capability has no scenarios/);
  });
  it("verified：日期与证据格式", () => {
    reg(cap({ verified: { date: "2026-12-01", evidence: ["test/a.ts", "https://example.com"], notes: "ok" } }));
    assert.match(bad({ verified: { date: "2026-02-31x" } }), /verified\.date must be a valid date/);
    assert.match(bad({ verified: { date: "2026-12-01", evidence: [1 as any] } }), /verified\.evidence must be an array of non-empty strings/);
    assert.match(bad({ verified: "yes" as any }), /verified must be an object/);
  });
  it("字符串规则规范成对象，缺省 enforcedBy 为 none", () => {
    assert.deepEqual(normalizeRules(cap({ rules: ["一句话", { text: "二", enforcedBy: "sdk" }] })), [
      { text: "一句话", enforcedBy: "none" },
      { text: "二", enforcedBy: "sdk" },
    ]);
  });
});

describe("说明卡与生成文档", () => {
  const def = (): CapabilityDef =>
    cap({
      status: "experimental",
      tags: ["demo"],
      input: sharedInput(),
      scenarios: {
        gen: { summary: "生成", input: { required: ["prompt"], properties: { prompt: { type: "string", description: "含 | 竖线\n和换行" } } }, example: { prompt: "x" } },
        lay: { summary: "拆图层", fixed: { layer: true }, input: { required: ["image"], properties: { image: { type: "string" } } } },
      },
      rules: [{ text: "只在 gen 里", scenarios: ["gen"], enforcedBy: "sdk" }, { text: "只在 lay 里", scenarios: ["lay"] }, "全局规则"],
      errors: [
        { id: "e-gen", match: { status: 400 }, scenarios: ["gen"], hint: "gen 的错误" },
        { id: "e-all", match: { status: [401, 403], contains: "key" }, hint: "全局的错误", nextAction: "ask_user" },
      ],
      verified: { date: "2026-12-01", evidence: ["test/x.ts"], notes: "n" },
      "x-billing": { paid: true },
    } as Partial<CapabilityDef>);
  it("说明卡按场景过滤规则与错误目录，带出 status / tags / verified / 扩展字段", () => {
    const ex = new Executor({ store: new SqliteStore(":memory:") });
    ex.register(def());
    const gen = ex.describe("t#gen")!;
    const lay = ex.describe("t#lay")!;
    assert.deepEqual(gen.rules.map((r) => r.text), ["只在 gen 里", "全局规则"]);
    assert.deepEqual(lay.rules.map((r) => r.text), ["只在 lay 里", "全局规则"]);
    assert.deepEqual(gen.errors.map((e) => e.id), ["e-gen", "e-all"]);
    assert.deepEqual(lay.errors.map((e) => e.id), ["e-all"]);
    assert.equal(gen.status, "experimental");
    assert.deepEqual(gen.tags, ["demo"]);
    assert.equal(gen.verified!.date, "2026-12-01");
    assert.deepEqual(gen.extensions, { "x-billing": { paid: true } });
    gen.tags.push("tampered");
    assert.deepEqual(ex.describe("t#gen")!.tags, ["demo"]); // 卡片是副本
  });
  it("生成的 Markdown：确定性、转义表格里的竖线与换行、各节齐全", () => {
    const md = renderCapabilityMarkdown(def());
    assert.equal(md, renderCapabilityMarkdown(def()));
    assert.match(md, /^<!-- 由 async-exec/);
    for (const h of ["## 场景", "### gen", "### lay", "## 规则", "## 错误目录", "## 验证状态", "## 自定义字段（`x-`）"]) assert.ok(md.includes(h), h);
    assert.match(md, /含 \\\| 竖线 和换行/);
    assert.match(md, /状态 `experimental`/);
    assert.match(md, /`x-billing`：`\{"paid":true\}`/);
    assert.match(md, /SDK（提交时校验）/);
    assert.match(md, /\| `e-all` \| status 401\/403 · contains "key" \| 全部 \| `ask_user` \| 全局的错误 \|/);
    assert.ok(md.endsWith("\n") && !md.endsWith("\n\n"));
  });
  it("没有场景的能力渲染“入参”表", () => {
    const md = renderCapabilityMarkdown(cap({ config: { BASE_URL: { default: "https://a.example.com", description: "根地址" } } }));
    assert.match(md, /## 入参/);
    assert.match(md, /## 部署配置/);
    assert.doesNotMatch(md, /## 场景/);
  });
});
