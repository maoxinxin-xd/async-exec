/**
 * Seedance 2.5 / 2.5 flash（火山方舟直连）：请求形状、场景边界、轮询结果、失败归类、取消。
 * 上游用本地模拟；响应体取自官方文档示例（查询任务 API，2026-12-01），尚未做真实调用。
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createExecutor, Executor, MemoryStore, type CapabilityDef, type Task } from "../src/index.js";
import { ARK_BASE_URL, SEEDANCE_2_5, SEEDANCE_2_5_FLASH, seedance25, TASKS_PATH } from "../capabilities/_shared/seedance-2-5.js";

const std = seedance25(SEEDANCE_2_5);
const flash = seedance25(SEEDANCE_2_5_FLASH);
const KEY = "fake-ark-key-for-tests";

// 官方文档「查询视频生成任务」的成功响应示例
const DOC_SUCCEEDED = {
  id: "cgt-2026****-****",
  model: "doubao-seedance-2-0-260128",
  status: "succeeded",
  content: { video_url: "https://ark-content-generation-cn-beijing.tos-cn-beijing.volces.com/xxx" },
  usage: { completion_tokens: 108900, total_tokens: 108900 },
  created_at: 1779348818,
  updated_at: 1779348874,
  resolution: "720p",
  ratio: "16:9",
  duration: 5,
  framespersecond: 24,
  service_tier: "default",
  execution_expires_after: 172800,
  generate_audio: true,
  draft: false,
  priority: 0,
};

type Call = { method: string; url: string; headers: Record<string, string>; body?: any };
const calls: Call[] = [];
let pollReplies: Array<() => Response> = [];
let submitReply: () => Response = () => json(200, { id: "cgt-test-1" });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch: typeof fetch = async (url, init = {}) => {
  const c: Call = { method: init.method ?? "GET", url: String(url), headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined };
  calls.push(c);
  if (c.method === "POST") return submitReply();
  if (c.method === "DELETE") return json(200, {});
  return (pollReplies.shift() ?? (() => json(200, DOC_SUCCEEDED)))();
};

const live: Executor[] = [];
async function mk(def: CapabilityDef = std) {
  const ex = await createExecutor({ store: new MemoryStore(), fetch: fakeFetch, secrets: (n) => (n === "ARK_API_KEY" ? KEY : undefined) }, [def]);
  live.push(ex);
  return ex;
}
afterEach(() => {
  while (live.length) live.pop()!.stop();
  calls.length = 0;
  pollReplies = [];
  submitReply = () => json(200, { id: "cgt-test-1" });
});

/** 轮询间隔是 10 秒：测试里把它压短 */
const fast = (def: CapabilityDef): CapabilityDef =>
  ({ ...def, execution: { ...(def.execution as any), poll: { ...(def.execution as any).poll, intervalMs: 5, maxIntervalMs: 5 } } }) as CapabilityDef;

async function run(def: CapabilityDef, address: string, input: unknown): Promise<Task> {
  const ex = await mk(fast(def));
  const { taskId } = await ex.submit(address, input);
  return (await ex.wait(taskId, { timeoutMs: 3000 }))!;
}
async function rejected(def: CapabilityDef, address: string, input: unknown, re: RegExp) {
  const t = await run(def, address, input);
  assert.equal(t.status, "failed", JSON.stringify(input).slice(0, 200));
  assert.equal(t.error!.code, "VALIDATION");
  assert.match(t.error!.message, re);
  assert.equal(calls.length, 0, "校验失败不能发请求");
}

const text = (t = "小猫打哈欠") => ({ type: "text", text: t });
const img = (role: string, n = 1) => ({ type: "image_url", image_url: { url: `https://x.example/${role}-${n}.png` }, role });
const vid = (n = 1) => ({ type: "video_url", video_url: { url: `https://x.example/v${n}.mp4` }, role: "reference_video" });
const aud = (n = 1) => ({ type: "audio_url", audio_url: { url: `https://x.example/a${n}.mp3` }, role: "reference_audio" });
const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i + 1));

describe("Seedance 2.5：定义", () => {
  for (const def of [std, flash]) {
    it(`${def.id}：注册零警告；直连方舟官方地址；只需要 ARK_API_KEY；6 个场景`, () => {
      const r = new Executor({ store: new MemoryStore() }).register(def);
      assert.deepEqual(r.warnings, []);
      assert.deepEqual(r.secrets, ["ARK_API_KEY"]);
      assert.deepEqual(r.config, ["BASE_URL"]);
      assert.deepEqual(r.scenarios, ["text", "first_frame", "first_last_frame", "reference", "edit", "extend"]);
      assert.equal(def.config!.BASE_URL!.default, ARK_BASE_URL);
    });
  }
  it("两个变体只有模型与限制不同", () => {
    assert.equal((std.execution as any).submit.body.model, "doubao-seedance-2-5-260628");
    assert.equal((flash.execution as any).submit.body.model, "doubao-seedance-2-5-flash-261115");
    assert.deepEqual((flash.input.properties as any).resolution.enum, ["480p", "720p"]);
  });
});

describe("Seedance 2.5：请求形状（按场景）", () => {
  it("text：content 原样透传，模型由定义给出，未传的可选参数不出现，带鉴权", async () => {
    const t = await run(std, "video.seedance-2-5#text", { content: [text()], ratio: "16:9", duration: 5 });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    const [submit] = calls;
    assert.equal(submit!.method, "POST");
    assert.equal(submit!.url, `${ARK_BASE_URL}${TASKS_PATH}`);
    assert.equal(submit!.headers.Authorization, `Bearer ${KEY}`);
    assert.deepEqual(submit!.body, { model: "doubao-seedance-2-5-260628", content: [text()], ratio: "16:9", duration: 5, watermark: false });
  });

  it("first_frame / first_last_frame：ratio 固定为 adaptive", async () => {
    await run(std, "video.seedance-2-5#first_frame", { content: [text(), img("first_frame")] });
    assert.equal(calls[0]!.body.ratio, "adaptive");
    assert.ok(!("omni_reference_task_type" in calls[0]!.body));
    calls.length = 0;
    await run(std, "video.seedance-2-5#first_last_frame", { content: [img("first_frame"), img("last_frame")] });
    assert.equal(calls[0]!.body.ratio, "adaptive");
  });

  it("reference / edit / extend：显式传 omni_reference_task_type；edit 固定 ratio=adaptive、duration=-1", async () => {
    await run(std, "video.seedance-2-5#reference", { content: [text(), img("reference_image"), aud()], duration: 10 });
    assert.equal(calls[0]!.body.omni_reference_task_type, "reference");
    assert.equal(calls[0]!.body.duration, 10);
    calls.length = 0;
    await run(std, "video.seedance-2-5#edit", { content: [text("把 @视频1 的衣服改成红色"), vid()] });
    assert.deepEqual([calls[0]!.body.omni_reference_task_type, calls[0]!.body.ratio, calls[0]!.body.duration], ["edit", "adaptive", -1]);
    calls.length = 0;
    await run(std, "video.seedance-2-5#extend", { content: [text("向后延长 @视频1"), vid()], duration: 8 });
    assert.deepEqual([calls[0]!.body.omni_reference_task_type, calls[0]!.body.ratio, calls[0]!.body.duration], ["extend", "adaptive", 8]);
  });

  it("每个场景的 example 都能直接提交", async () => {
    for (const [name, sc] of Object.entries(std.scenarios!)) {
      calls.length = 0;
      const t = await run(std, `video.seedance-2-5#${name}`, sc.example);
      assert.equal(t.status, "succeeded", `${name}: ${JSON.stringify(t.error)}`);
    }
  });
});

describe("Seedance 2.5：场景边界（本地拒绝，不发请求）", () => {
  it("场景之间的 role 互斥：首帧场景不收参考图；参考场景不收首帧", async () => {
    await rejected(std, "video.seedance-2-5#first_frame", { content: [img("reference_image")] }, /content/);
    await rejected(std, "video.seedance-2-5#reference", { content: [text(), img("first_frame")] }, /content/);
    await rejected(std, "video.seedance-2-5#text", { content: [text(), img("first_frame")] }, /content/);
  });
  it("首帧必须显式写 role；首帧恰好 1 张；首尾帧各 1 张", async () => {
    await rejected(std, "video.seedance-2-5#first_frame", { content: [{ type: "image_url", image_url: { url: "https://x.example/a.png" } }] }, /content/);
    await rejected(std, "video.seedance-2-5#first_frame", { content: [img("first_frame", 1), img("first_frame", 2)] }, /2 first-frame images; expected exactly 1/);
    await rejected(std, "video.seedance-2-5#first_last_frame", { content: [img("first_frame", 1), img("first_frame", 2)] }, /0 last-frame images; expected exactly 1/);
  });
  it("固定值不能由调用方传：首帧场景不能传 ratio；编辑场景不能传 duration", async () => {
    await rejected(std, "video.seedance-2-5#first_frame", { content: [img("first_frame")], ratio: "16:9" }, /ratio/);
    await rejected(std, "video.seedance-2-5#edit", { content: [text(), vid()], duration: 5 }, /duration/);
  });
  it("参考至少 1 个素材；编辑 / 延长必须有提示词和参考视频", async () => {
    await rejected(std, "video.seedance-2-5#reference", { content: [text()] }, /0 reference media; expected at least 1/);
    await rejected(std, "video.seedance-2-5#edit", { content: [vid(), img("reference_image")] }, /0 text prompts; expected exactly 1/);
    await rejected(std, "video.seedance-2-5#extend", { content: [text(), img("reference_image")] }, /0 reference videos/);
  });
  it("提示词最多 1 个；时长只能是 -1 或 4–30；未知字段拒绝", async () => {
    await rejected(std, "video.seedance-2-5#reference", { content: [text(), text(), img("reference_image")] }, /2 text prompts; expected at most 1/);
    await rejected(std, "video.seedance-2-5#text", { content: [text()], duration: 3 }, /duration/);
    await rejected(std, "video.seedance-2-5#text", { content: [text()], seed: 1 }, /seed/);
  });
  it("素材上限：2.5 收 30 张参考图，flash 只收 10 张；flash 不支持 1080p", async () => {
    const t = await run(std, "video.seedance-2-5#reference", { content: [text(), ...many(30, (i) => img("reference_image", i))] });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    calls.length = 0;
    await rejected(std, "video.seedance-2-5#reference", { content: [text(), ...many(31, (i) => img("reference_image", i))] }, /31 reference images; expected at most 30/);
    await rejected(flash, "video.seedance-2-5-flash#reference", { content: [text(), ...many(11, (i) => img("reference_image", i))] }, /11 reference images; expected at most 10/);
    await rejected(flash, "video.seedance-2-5-flash#reference", { content: [text(), ...many(6, vid)] }, /6 reference videos; expected at most 5/);
    await rejected(flash, "video.seedance-2-5-flash#text", { content: [text()], resolution: "1080p" }, /resolution/);
  });
});

describe("Seedance 2.5：content 元素写错时报错只说真正的原因", () => {
  const msg = async (scenario: string, content: unknown[]) => {
    const t = await run(std, `video.seedance-2-5#${scenario}`, { content });
    assert.equal(t.error!.code, "VALIDATION");
    return t.error!.message;
  };
  it("role 写错：只报 role 应该是什么，不再列出其他分支的“缺 text / 多 image_url”", async () => {
    assert.equal(await msg("first_frame", [img("reference_image")]), '/content/0/role must be "first_frame"');
  });
  it("type 写错：列出允许的 type", async () => {
    assert.equal(await msg("reference", [text(), { type: "img", url: "https://x.example/a.png" }]), '/content/1/type must be one of: "text", "image_url", "video_url", "audio_url"');
  });
  it("漏写 role：指出缺哪个字段", async () => {
    assert.equal(await msg("reference", [text(), { type: "video_url", video_url: { url: "https://x.example/a.mp4" } }]), 'missing required field "role" in /content/1');
  });
});

describe("Seedance 2.5：轮询、结果、失败、取消", () => {
  it("queued → running → succeeded；结果按映射整理（官方示例响应）", async () => {
    pollReplies = [() => json(200, { id: "cgt-test-1", status: "queued" }), () => json(200, { id: "cgt-test-1", status: "running" })];
    const t = await run(std, "video.seedance-2-5#text", { content: [text()] });
    assert.equal(t.status, "succeeded", JSON.stringify(t.error));
    assert.deepEqual(t.result, {
      video_url: DOC_SUCCEEDED.content.video_url,
      duration: 5,
      ratio: "16:9",
      resolution: "720p",
      framespersecond: 24,
      generate_audio: true,
      model: "doubao-seedance-2-0-260128",
      usage: { completion_tokens: 108900, total_tokens: 108900 },
    });
    const polls = calls.filter((c) => c.method === "GET");
    assert.equal(polls.length, 3);
    assert.equal(polls[0]!.url, `${ARK_BASE_URL}${TASKS_PATH}/cgt-test-1`);
    assert.equal(polls[0]!.headers.Authorization, `Bearer ${KEY}`);
  });

  it("return_last_frame：结果里带尾帧链接", async () => {
    pollReplies = [() => json(200, { ...DOC_SUCCEEDED, content: { ...DOC_SUCCEEDED.content, last_frame_url: "https://x.example/last.jpg" } })];
    const t = await run(std, "video.seedance-2-5#text", { content: [text()], return_last_frame: true });
    assert.equal((t.result as any).last_frame_url, "https://x.example/last.jpg");
    assert.equal(calls[0]!.body.return_last_frame, true);
  });

  it("任务失败（异步报错 TaskTypeConstraint）→ REMOTE_TASK_FAILED + 错误目录提示", async () => {
    pollReplies = [
      () => json(200, { id: "cgt-test-1", status: "failed", error: { code: "InvalidParameter.TaskTypeConstraint", message: "The parameter(s) ratio specified in the request is/are not valid." } }),
    ];
    const t = await run(std, "video.seedance-2-5#reference", { content: [text(), vid()] });
    assert.equal(t.status, "failed");
    assert.equal(t.error!.code, "REMOTE_TASK_FAILED");
    assert.match(t.error!.message, /ratio/);
    assert.equal(t.error!.rule, "task-type-constraint");
  });

  it("expired / 上游 cancelled → failed", async () => {
    for (const status of ["expired", "cancelled"]) {
      calls.length = 0;
      pollReplies = [() => json(200, { id: "cgt-test-1", status })];
      const t = await run(std, "video.seedance-2-5#text", { content: [text()] });
      assert.equal(t.status, "failed", status);
    }
  });

  it("提交被拒：真人素材 → UPSTREAM_REJECTED + real-person 提示；未开通模型 → ask_user", async () => {
    submitReply = () => json(400, { error: { code: "InputImageSensitiveContentDetected.PrivacyInformation", message: "The request failed because the input image may contain real person." } });
    let t = await run(std, "video.seedance-2-5#first_frame", { content: [img("first_frame")] });
    assert.equal(t.error!.code, "UPSTREAM_REJECTED");
    assert.equal(t.error!.rule, "real-person");
    assert.equal(t.error!.nextAction, "fix_input");
    calls.length = 0;
    submitReply = () => json(404, { error: { code: "ModelNotOpen", message: "Your account has not activated the model." } });
    t = await run(std, "video.seedance-2-5#text", { content: [text()] });
    assert.equal(t.error!.rule, "model-not-open");
    assert.equal(t.error!.nextAction, "ask_user");
  });

  it("提交时 5xx → unknown，不重发（按次计费）", async () => {
    submitReply = () => json(502, { error: { code: "InternalServiceError", message: "bad gateway" } });
    const t = await run(std, "video.seedance-2-5#text", { content: [text()] });
    assert.equal(t.status, "unknown");
    assert.equal(t.error!.rule, "outcome-unknown");
    assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  });

  it("取消：调用 DELETE /tasks/{id}", async () => {
    pollReplies = Array.from({ length: 50 }, () => () => json(200, { id: "cgt-test-1", status: "queued" }));
    const ex = await mk(fast(std));
    const { taskId } = await ex.submit("video.seedance-2-5#text", { content: [text()] });
    for (let i = 0; i < 100 && (await ex.get(taskId))!.status !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
    const t = await ex.cancel(taskId);
    assert.equal(t!.status, "cancelled");
    const del = calls.find((c) => c.method === "DELETE");
    assert.equal(del!.url, `${ARK_BASE_URL}${TASKS_PATH}/cgt-test-1`);
  });
});
