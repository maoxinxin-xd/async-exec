import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import {
  ajvEngine,
  cindyMediaDriver,
  createExecutor,
  decodeHostReply,
  Executor,
  MemoryStore,
  precompiledEngine,
  setValidatorEngine,
  SqliteStore,
  type CapabilityDef,
  type Driver,
  type ExecutorOptions,
  type Store,
  type TaskRecord,
} from "../src/index.js";
import { generateStandaloneValidators } from "../src/standalone.js";
import { CAPABILITY_ID, MODEL, seedream5ProCindyMedia } from "../capabilities/image.seedream-5-pro.cindy-media/capability.js";

const fx = (n: string) => JSON.parse(readFileSync(new URL(`../capabilities/image.seedream-5-pro.cindy-media/fixtures/${n}.json`, import.meta.url), "utf8"));
const ADDR = `${CAPABILITY_ID}#generate`;

type Msg = { type: string; kind: string; operation: string; model: string; body: any };
const sent: Msg[] = [];
let reply: (m: Msg) => unknown = () => ok(200, fx("text2image"));
function ok(status: number, body: unknown, encoding: "utf8" | "base64" | "object" = "utf8") {
  const text = JSON.stringify(body);
  if (encoding === "object") return { ok: true, status, contentType: "application/json", body };
  if (encoding === "base64") return { ok: true, status, contentType: "application/json; charset=utf-8", encoding: "base64", body: Buffer.from(text).toString("base64") };
  return { ok: true, status, contentType: "application/json; charset=utf-8", encoding: "utf8", body: text };
}
const send = async (m: unknown) => {
  sent.push(m as Msg);
  return reply(m as Msg);
};

const live: Executor[] = [];
async function mk(opts: Partial<ExecutorOptions> = {}, caps: CapabilityDef[] = [seedream5ProCindyMedia]) {
  const ex = await createExecutor({ store: new MemoryStore(), drivers: [cindyMediaDriver({ send })], ...opts }, caps);
  live.push(ex);
  return ex;
}
afterEach(() => {
  while (live.length) live.pop()!.stop();
  sent.length = 0;
  reply = () => ok(200, fx("text2image"));
  setValidatorEngine(ajvEngine());
});
async function run(params: unknown, opts: Partial<ExecutorOptions> = {}) {
  const ex = await mk(opts);
  const { taskId } = await ex.submit(ADDR, params);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
}
async function rejected(params: unknown, re: RegExp) {
  const t = await run(params);
  assert.equal(t.status, "failed", JSON.stringify(params));
  assert.equal(t.error!.code, "VALIDATION");
  assert.match(t.error!.message, re);
  assert.equal(sent.length, 0, "校验失败不能调用宿主");
}

describe("cindy-media driver：Seedream 5 pro 能力", () => {
  it("独立定义：没有 config、没有 secrets，注册零警告", () => {
    const r = new Executor({ store: new MemoryStore(), drivers: [cindyMediaDriver({ send })] }).register(seedream5ProCindyMedia);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.secrets, []);
    assert.deepEqual(r.config, []);
    assert.deepEqual(r.scenarios, ["generate"]);
  });

  it("请求形状：model 由定义给出、不进 body；缺省值补齐", async () => {
    const t = await run({ prompt: "一只橘猫", size: "1K" });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], {
      type: "cindy-request",
      kind: "media_request",
      operation: "image.generate",
      model: MODEL,
      body: { prompt: "一只橘猫", size: "1K", response_format: "url", watermark: false },
    });
    assert.equal((t.result as any).data[0].size, "1248x832");
  });

  for (const enc of ["utf8", "base64", "object"] as const) {
    it(`宿主返回 ${enc} 编码的 body 都能解出结果`, async () => {
      reply = () => ok(200, fx("text2image"), enc);
      const t = await run({ prompt: "x" });
      assert.equal(t.status, "succeeded", JSON.stringify(t.error));
      assert.equal((t.result as any).usage.output_tokens, 4056);
    });
  }

  it("decodeHostReply：二进制 base64 原样交给结果映射；缺 status 为 undefined", () => {
    const bin = decodeHostReply({ ok: true, status: 200, contentType: "audio/mpeg", encoding: "base64", body: "AAEC" });
    assert.deepEqual(bin.json, { contentType: "audio/mpeg", encoding: "base64", data: "AAEC" });
    assert.equal(decodeHostReply({ ok: true, body: "{}" }).status, undefined);
  });

  // ── 字段边界（rules 的证据） ──
  it("Guide 之外的原生字段（layer_decomposition、background 等）本地拒绝", async () => {
    await rejected({ prompt: "x", layer_decomposition: true }, /layer_decomposition/);
    await rejected({ prompt: "x", background: "transparent" }, /background/);
  });
  it("guidance_scale、组图、stream、tools、seed 不收", async () => {
    for (const k of [{ guidance_scale: 5 }, { sequential_image_generation: "auto" }, { stream: false }, { tools: [] }, { seed: 1 }]) {
      await rejected({ prompt: "x", ...k }, new RegExp(Object.keys(k)[0]!));
    }
  });
  it("model 不能从入参传入", async () => {
    await rejected({ prompt: "x", model: "other" }, /model/);
  });
  it("image 最多 10 张；size 不收 4K / auto / 超限", async () => {
    await rejected({ prompt: "x", image: Array.from({ length: 11 }, (_, i) => `https://x.example/${i}.png`) }, /image/);
    for (const size of ["4K", "auto", "4000x4000", "200x5000"]) await rejected({ prompt: "x", size }, /size/);
    const t = await run({ prompt: "x", image: ["https://x.example/a.png", "https://x.example/b.png"], size: "2048x1152" });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
  });

  // ── 结果分类 ──
  it("上游 400（参考图下载失败）→ UPSTREAM_REJECTED + 错误目录提示", async () => {
    reply = () => ok(400, { error: { code: "InvalidParameter", message: "Error while downloading the image" } });
    const t = await run({ prompt: "x", image: "https://x.example/missing.png" });
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "UPSTREAM_REJECTED");
    assert.equal(t.error!.rule, "image-download-failed");
    assert.equal(t.error!.nextAction, "fix_input");
  });
  it("宿主拒绝（未声明 / 未审批 media_request）→ CONFIG，不重试", async () => {
    reply = () => ({ ok: false, errorCode: "PERMISSION_DENIED", message: "media_request not approved" });
    const t = await run({ prompt: "x" });
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "CONFIG");
    assert.equal((t.error!.details as any)?.hostErrorCode, "PERMISSION_DENIED");
    assert.equal(sent.length, 1);
  });
  it("宿主额度不足 → AUTH + host-quota 提示", async () => {
    reply = () => ({ ok: false, errorCode: "QUOTA_EXCEEDED", message: "no credit" });
    const t = await run({ prompt: "x" });
    assert.equal(t.error!.code, "AUTH");
    assert.equal(t.error!.rule, "host-quota");
    assert.equal(t.error!.nextAction, "ask_user");
  });
  it("宿主限流 → RATE_LIMIT，自动退避重试后成功", async () => {
    let n = 0;
    reply = () => (n++ === 0 ? { ok: false, errorCode: "RATE_LIMITED", message: "slow down" } : ok(200, fx("text2image")));
    const t = await run({ prompt: "x" });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    assert.equal(sent.length, 2);
  });
  it("宿主超时 / 抛错 / 无 status → unknown，绝不重发", async () => {
    const fast = { ...seedream5ProCindyMedia, policy: { ...seedream5ProCindyMedia.policy, submitTimeoutMs: 100 } } as CapabilityDef;
    for (const r of [() => new Promise(() => {}), () => Promise.reject(new Error("bridge closed")), () => ({ ok: true, body: "{}" })]) {
      sent.length = 0;
      reply = r as any;
      const ex = await mk({}, [fast]);
      const { taskId } = await ex.submit(ADDR, { prompt: "x" });
      const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
      assert.equal(t.status, "unknown");
      assert.equal(t.error!.code, "OUTCOME_UNKNOWN");
      assert.equal(sent.length, 1);
    }
  });
  it("请求在途时状态仍是 pending，但 submitting=true 且有 startedAt；完成后 submitting=false", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    reply = async () => {
      await gate;
      return ok(200, fx("text2image"));
    };
    const ex = await mk();
    const { taskId } = await ex.submit(ADDR, { prompt: "x" });
    for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const mid = (await ex.get(taskId))!;
    assert.equal(mid.status, "pending");
    assert.equal(mid.submitting, true);
    assert.equal(typeof mid.startedAt, "number");
    release();
    const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "succeeded");
    assert.equal(t.submitting, false);
  });
  it("上游 5xx：不幂等 → unknown，带 outcome-unknown 提示", async () => {
    reply = () => ok(502, { error: "bad gateway" });
    const t = await run({ prompt: "x" });
    assert.equal(t.status, "unknown");
    assert.equal(t.error!.rule, "outcome-unknown");
    assert.equal(sent.length, 1);
  });

  it("不在插件里且没注入 send：任务以 CONFIG 失败，而不是崩溃", async () => {
    const ex = await createExecutor({ store: new MemoryStore() }, [seedream5ProCindyMedia]);
    live.push(ex);
    const { taskId } = await ex.submit(ADDR, { prompt: "x" });
    const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "CONFIG");
  });
});

describe("cindy-media driver：定义校验", () => {
  const base = (execution: unknown) => ({ ...seedream5ProCindyMedia, id: "t.cm", execution }) as unknown as CapabilityDef;
  const reg = (execution: unknown) => new Executor({ store: new MemoryStore(), drivers: [cindyMediaDriver({ send })] }).register(base(execution));
  it("缺 operation / model、未知键、poll 模式都在注册时报错", () => {
    assert.throws(() => reg({ driver: "cindy-media", submit: { model: MODEL } }), /operation/);
    assert.throws(() => reg({ driver: "cindy-media", submit: { operation: "image.generate" } }), /model/);
    assert.throws(() => reg({ driver: "cindy-media", submit: { operation: "image.generate", model: MODEL, url: "x" } }), /url/);
    assert.throws(() => reg({ driver: "cindy-media", submit: { operation: "video.generate", model: MODEL } }), /operation/);
    assert.throws(
      () => new Executor({ store: new MemoryStore() }).register({ ...base({ driver: "cindy-media", submit: { operation: "image.generate", model: MODEL } }), completion: { mode: "poll" } } as any),
      /poll|sync/,
    );
  });
});

describe("driver 注册表", () => {
  const fake = (name: string): Driver => ({
    name,
    validate: () => [],
    templates: () => [],
    supportsCancel: () => false,
    pollTiming: () => ({ intervalMs: 10, maxIntervalMs: 10, backoff: 1 }) as any,
    submit: async () => ({ kind: "accepted", reply: { status: 200, text: '{"data":[{"url":"u"}]}', json: { data: [{ url: "u" }] } } }),
    poll: async () => ({ kind: "fatal", error: { code: "CONFIG", message: "n/a", retryable: false } as any }),
    cancel: async () => false,
  });
  it("第三方 driver 必须以 x- 命名", () => {
    assert.throws(() => new Executor({ store: new MemoryStore(), drivers: [fake("grpc")] }), /x-/);
    assert.doesNotThrow(() => new Executor({ store: new MemoryStore(), drivers: [fake("x-grpc")] }));
  });
  it("同名可以替换内置 driver", async () => {
    const ex = await createExecutor({ store: new MemoryStore(), drivers: [fake("cindy-media")] }, [seedream5ProCindyMedia]);
    live.push(ex);
    const { taskId } = await ex.submit(ADDR, { prompt: "x" });
    const t = (await ex.wait(taskId, { timeoutMs: 3000 }))!;
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
  });
  it("未注册的 driver 名在注册能力时报错并列出可用项", () => {
    const def = { ...seedream5ProCindyMedia, id: "t.x", execution: { driver: "x-none" } } as unknown as CapabilityDef;
    assert.throws(() => new Executor({ store: new MemoryStore() }).register(def), /available: http, cindy-media/);
  });
});

describe("预编译校验器与 Ajv 运行时等价", () => {
  it("同一批入参：结果与错误完全一致", async () => {
    const cases = [
      { prompt: "x" },
      { prompt: "x", size: "1K", output_format: "png" },
      { prompt: "" },
      { prompt: "x", seed: 1 },
      { prompt: "x", image: [] },
      { prompt: "x", size: "4K" },
      { prompt: "x", watermark: "yes" },
      "not-an-object",
    ];
    const outcome = async () => {
      const out: unknown[] = [];
      for (const c of cases) {
        sent.length = 0;
        const t = await run(c);
        out.push([t.status, t.error?.code, t.error?.message, sent.map((m) => m.body)]);
      }
      return out;
    };
    const viaAjv = await outcome();
    const { code } = generateStandaloneValidators([seedream5ProCindyMedia]);
    const mod: { exports: any } = { exports: {} };
    new Function("module", "exports", "require", code)(mod, mod.exports, (await import("node:module")).createRequire(import.meta.url));
    setValidatorEngine(precompiledEngine(mod.exports.validators ?? mod.exports));
    const viaPre = await outcome();
    assert.deepEqual(viaPre, viaAjv);
  });
  it("缺预编译项时给出明确错误", () => {
    setValidatorEngine(precompiledEngine({}));
    assert.throws(() => new Executor({ store: new MemoryStore(), drivers: [cindyMediaDriver({ send })] }).register(seedream5ProCindyMedia), /precompiled|not found|missing/i);
  });
});

describe("MemoryStore 与 SqliteStore 行为一致", () => {
  const rec = (id: string, over: Partial<TaskRecord> = {}): TaskRecord => ({
    id, capabilityId: "c", scenario: "s", capabilityVersion: "1", capabilitySnapshot: {} as CapabilityDef, status: "pending",
    submitting: false, input: { n: id }, submitAttempts: 0, pollCount: 0, pollFailures: 0, createdAt: 1, updatedAt: 1, ...over,
  });
  async function exercise(s: Store) {
    const out: unknown[] = [];
    await s.insert(rec("a", { clientRequestId: "k", createdAt: 1 }));
    await s.insert(rec("b", { clientRequestId: "k", scenario: "t", createdAt: 2 }));
    await s.insert(rec("c", { status: "succeeded", createdAt: 3, finishedAt: 3 }));
    out.push(!!(await s.update("a", { status: "running" }, { onlyIfStatusIn: ["pending"] })));
    out.push(!!(await s.update("a", { status: "succeeded" }, { onlyIfStatusIn: ["pending"] })));
    out.push(!!(await s.update("zzz", { status: "running" })));
    const got = (await s.get("a"))!;
    (got.input as any).n = "mutated";
    out.push((await s.get("a"))!.input, (await s.get("a"))!.status);
    out.push((await s.findByClientRequestId("c", "k", "s"))?.id, (await s.findByClientRequestId("c", "k", "t"))?.id, (await s.findByClientRequestId("c", "k", "u"))?.id);
    out.push((await s.listByStatuses(["pending", "running"])).map((r) => r.id));
    const p1 = await s.list({ limit: 2 } as any);
    const p2 = await s.list({ limit: 2, cursor: p1.nextCursor } as any);
    out.push(p1.items.map((r) => r.id), p2.items.map((r) => r.id), p2.nextCursor);
    out.push(await s.deleteFinishedBefore(10), (await s.get("c"))?.id);
    await s.close();
    return out;
  }
  it("同一套操作，两种存储结果完全一致", async () => {
    assert.deepEqual(await exercise(new MemoryStore()), await exercise(new SqliteStore(":memory:")));
  });
});
