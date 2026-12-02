/**
 * Seedance 2.5 系列（火山方舟，直连官方接口）的能力定义工厂。
 *
 * Seedance 2.5 和 2.5 flash 的接口、参数、任务类型完全相同，只在限制上不同（参考素材数量、分辨率）。
 * 限制不同就是不同的能力（见 skill 的 scenarios.md），这里用一个工厂生成两份定义，各自独立导出 JSON、各自验证。
 *
 * 官方文档（2026-12-01 更新）：
 *   创建任务  https://ark.volcengine.com/region:cn-beijing/docs/create-video-generation-task-api
 *   查询任务  https://ark.volcengine.com/region:cn-beijing/docs/get-video-generation-task-api
 *   取消任务  https://ark.volcengine.com/region:cn-beijing/docs/cancel-or-delete-video-generation-tasks-api
 *   2.5 教程  https://ark.volcengine.com/region:cn-beijing/docs/seedance-2-5
 *   错误码    https://ark.volcengine.com/region:cn-beijing/docs/error-codes
 */
import { CAPABILITY_SCHEMA_URL, defineCapability, type CapabilityDef, type CheckDef, type JsonSchema } from "../../src/core.js";

export const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
export const TASKS_PATH = "/contents/generations/tasks";

export const DOCS = {
  create: "https://ark.volcengine.com/region:cn-beijing/docs/create-video-generation-task-api",
  get: "https://ark.volcengine.com/region:cn-beijing/docs/get-video-generation-task-api",
  cancel: "https://ark.volcengine.com/region:cn-beijing/docs/cancel-or-delete-video-generation-tasks-api",
  guide: "https://ark.volcengine.com/region:cn-beijing/docs/seedance-2-5",
  errors: "https://ark.volcengine.com/region:cn-beijing/docs/error-codes",
};

export interface SeedanceVariant {
  id: string;
  model: string;
  title: string;
  resolutions: string[];
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
  /** 测试文件（作为 sdk 规则的证据） */
  testFile: string;
}

export const SEEDANCE_2_5: SeedanceVariant = {
  id: "video.seedance-2-5",
  model: "doubao-seedance-2-5-260628",
  title: "Seedance 2.5",
  resolutions: ["480p", "720p", "1080p", "4k"],
  maxImages: 30,
  maxVideos: 10,
  maxAudios: 10,
  testFile: "test/seedance.test.ts",
};

export const SEEDANCE_2_5_FLASH: SeedanceVariant = {
  id: "video.seedance-2-5-flash",
  model: "doubao-seedance-2-5-flash-261115",
  title: "Seedance 2.5 flash",
  resolutions: ["480p", "720p"],
  maxImages: 10,
  maxVideos: 5,
  maxAudios: 5,
  testFile: "test/seedance.test.ts",
};

// ───────────── content 数组的元素形状（每种形状显式 additionalProperties:false：严格化不会深入 anyOf） ─────────────

const mediaRef = (description: string): JsonSchema => ({
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: { url: { type: "string", minLength: 1, description } },
});

const textItem: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "text"],
  properties: {
    type: { const: "text" },
    text: {
      type: "string",
      minLength: 1,
      description: "提示词。中文建议不超过 500 字。参考素材在提示词里用 @图片1 / @视频1 / @音频1 按各自在 content 里的顺序指代。",
    },
  },
};

const imageItem = (roles: string[]): JsonSchema => ({
  type: "object",
  additionalProperties: false,
  required: ["type", "image_url", "role"],
  properties: {
    type: { const: "image_url" },
    image_url: mediaRef("图片：公网 URL、data:image/<小写格式>;base64,<数据>，或素材 ID asset://<ID>。单张 < 30 MB，宽高 300–6000 px，宽高比 0.4–2.5。"),
    role: roles.length === 1 ? { const: roles[0] } : { enum: roles },
  },
});

const videoItem: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "video_url", "role"],
  properties: {
    type: { const: "video_url" },
    video_url: mediaRef("参考视频：公网 URL 或素材 ID asset://<ID>（不支持 base64）。mp4/mov，单个 2–30 秒、所有视频合计 ≤ 30 秒，≤ 200 MB，24–60 fps。"),
    role: { const: "reference_video" },
  },
};

const audioItem: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "audio_url", "role"],
  properties: {
    type: { const: "audio_url" },
    audio_url: mediaRef("参考音频：公网 URL、data:audio/<小写格式>;base64,<数据>，或素材 ID asset://<ID>。wav/mp3，单段 2–30 秒、合计 ≤ 30 秒，≤ 15 MB。"),
    role: { const: "reference_audio" },
  },
};

const content = (items: JsonSchema[], minItems: number, maxItems: number, description: string): JsonSchema => ({
  type: "array",
  minItems,
  maxItems,
  items: { anyOf: items },
  description,
});

const count = (where: Record<string, string | string[]>, min: number | undefined, max: number | undefined, label: string): CheckDef => ({
  kind: "count",
  field: "content",
  where,
  ...(min !== undefined ? { min } : {}),
  ...(max !== undefined ? { max } : {}),
  label,
});

const RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"];
const DURATIONS = [-1, ...Array.from({ length: 27 }, (_, i) => i + 4)]; // -1 或 4–30

export function seedance25(v: SeedanceVariant): CapabilityDef {
  const auth = { Authorization: "Bearer {{secret.ARK_API_KEY}}" };
  const referenceItems = [textItem, imageItem(["reference_image"]), videoItem, audioItem];
  const maxReference = 1 + v.maxImages + v.maxVideos + v.maxAudios;
  const referenceLimits: CheckDef[] = [
    count({ type: "text" }, undefined, 1, "text prompts"),
    count({ role: "reference_image" }, undefined, v.maxImages, "reference images"),
    count({ role: "reference_video" }, undefined, v.maxVideos, "reference videos"),
    count({ role: "reference_audio" }, undefined, v.maxAudios, "reference audios"),
  ];
  const ex = (s: string) => `https://example.com/${s}`;

  return defineCapability({
    $schema: CAPABILITY_SCHEMA_URL,
    schemaVersion: 1,
    id: v.id,
    version: "1",
    status: "experimental",
    tags: ["video", "seedance", "volcengine"],
    description:
      `${v.title}（火山方舟，直连官方接口）：文生视频、首帧 / 首尾帧生视频、全模态参考生视频（图片 ${v.maxImages} 张 / 视频 ${v.maxVideos} 个 / 音频 ${v.maxAudios} 段）、视频编辑与延长。` +
      `输出 ${v.resolutions.join(" / ")}，4–30 秒，可带同步音频。异步任务，通常数分钟完成；按 token 计费（有最低用量）。视频链接 24 小时有效、最多下载 100 次。`,

    config: {
      BASE_URL: {
        description: "方舟 API 的 base URL（含 /api/v3，不带结尾斜杠）。走网关或其他地域时覆盖。",
        default: ARK_BASE_URL,
        pattern: "^https?://[^\\s?#]*[^/\\s?#]$",
      },
    },
    secrets: { ARK_API_KEY: { description: "火山方舟 API Key：方舟控制台 → API Key 管理。账号需先开通该模型（余额 > 200 元或有资源包）。" } },

    input: {
      type: "object",
      properties: {
        resolution: { type: "string", enum: v.resolutions, description: `分辨率，缺省 720p。可选 ${v.resolutions.join(" / ")}。` },
        ratio: { type: "string", enum: RATIOS, description: "宽高比，缺省 adaptive（按提示词和素材自动选）。" },
        duration: { type: "integer", enum: DURATIONS, description: "时长（秒）：4–30，或 -1 由模型在有效范围内自动选择（缺省 -1）。按时长计费。" },
        generate_audio: { type: "boolean", description: "是否生成与画面同步的声音（人声、音效、背景音乐），缺省 true。对白放在双引号里效果更好。" },
        watermark: { type: "boolean", default: false, description: "是否在右下角加“AI 生成”水印，缺省 false。" },
        output_format: { type: "string", enum: ["mp4", "mov"], description: "输出格式，缺省 mp4。mov（yuv444p + PCM）色彩保真更好，适合后期；部分播放器不支持。" },
        return_last_frame: { type: "boolean", description: "是否返回尾帧图（jpeg），用于把多段视频首尾相接。" },
        priority: { type: "integer", minimum: 0, maximum: 9, description: "同一接入点内的排队优先级 0–9，越大越先执行，缺省 0。" },
        safety_identifier: { type: "string", minLength: 1, maxLength: 64, description: "终端用户的固定标识（建议哈希后的用户 ID），用于平台安全检测。" },
      },
    },

    scenarios: {
      text: {
        summary: "文生视频：只用提示词。",
        when: "没有任何素材时用。有首帧图用 first_frame；有参考图 / 视频 / 音频用 reference。",
        input: {
          required: ["content"],
          properties: { content: content([textItem], 1, 1, "恰好 1 个文本元素。") },
        },
        example: { content: [{ type: "text", text: "小猫对着镜头打哈欠，午后阳光，电影感" }], ratio: "16:9", duration: 5 },
      },
      first_frame: {
        summary: "首帧生视频：指定 1 张图作为第一帧。",
        when: "要求第一帧严格等于某张图时用。输出宽高比自动跟随首帧图（ratio 固定为 adaptive）。",
        input: {
          required: ["content"],
          properties: {
            content: content([textItem, imageItem(["first_frame"])], 1, 2, "1 张 role=first_frame 的图片，加可选的 1 个文本提示词。"),
          },
        },
        omit: ["ratio"],
        fixed: { ratio: "adaptive" },
        checks: [count({ role: "first_frame" }, 1, 1, "first-frame images"), count({ type: "text" }, undefined, 1, "text prompts")],
        example: {
          content: [
            { type: "text", text: "镜头缓缓推进，人物回头微笑" },
            { type: "image_url", image_url: { url: ex("first.png") }, role: "first_frame" },
          ],
          duration: 5,
        },
      },
      first_last_frame: {
        summary: "首尾帧生视频：指定第一帧和最后一帧。",
        when: "要严格控制开头和结尾画面时用。尾帧宽高比与首帧不一致时会被裁剪适配。",
        input: {
          required: ["content"],
          properties: {
            content: content([textItem, imageItem(["first_frame", "last_frame"])], 2, 3, "1 张 role=first_frame、1 张 role=last_frame 的图片，加可选的 1 个文本提示词。"),
          },
        },
        omit: ["ratio"],
        fixed: { ratio: "adaptive" },
        checks: [
          count({ role: "first_frame" }, 1, 1, "first-frame images"),
          count({ role: "last_frame" }, 1, 1, "last-frame images"),
          count({ type: "text" }, undefined, 1, "text prompts"),
        ],
        example: {
          content: [
            { type: "text", text: "花苞缓缓绽放成盛开的花" },
            { type: "image_url", image_url: { url: ex("bud.png") }, role: "first_frame" },
            { type: "image_url", image_url: { url: ex("bloom.png") }, role: "last_frame" },
          ],
        },
      },
      reference: {
        summary: `全模态参考生视频：参考图片（≤ ${v.maxImages}）、视频（≤ ${v.maxVideos}）、音频（≤ ${v.maxAudios}）生成新视频。`,
        when: "要参考人物、物体、风格、运镜、音色等生成全新视频时用。改已有视频用 edit，接着已有视频往前 / 往后拍用 extend。",
        input: {
          required: ["content"],
          properties: {
            content: content(referenceItems, 1, maxReference, "参考素材（role 分别为 reference_image / reference_video / reference_audio）加可选的 1 个文本提示词；至少 1 个素材。"),
          },
        },
        fixed: { omni_reference_task_type: "reference" },
        checks: [count({ type: ["image_url", "video_url", "audio_url"] }, 1, undefined, "reference media"), ...referenceLimits],
        example: {
          content: [
            { type: "text", text: "@图片1 里的小狗在海边奔跑，参考 @视频1 的运镜" },
            { type: "image_url", image_url: { url: ex("dog.png") }, role: "reference_image" },
            { type: "video_url", video_url: { url: ex("camera.mp4") }, role: "reference_video" },
          ],
          ratio: "16:9",
          duration: 10,
        },
      },
      edit: {
        summary: "视频编辑：替换主体、增删对象、局部重绘、改音频等，输出与原视频同宽高比、同时长。",
        when: "修改已有视频时用。提示词要写明编辑意图（编辑 / 增加 / 删除 / 修改 / 替换 / 改成），并用 @视频1 指明要编辑的视频。",
        input: {
          required: ["content"],
          properties: {
            content: content(referenceItems, 2, maxReference, "1 个文本提示词（写明编辑意图）+ 至少 1 个 role=reference_video 的待编辑视频（4–30 秒），可再加参考图片 / 音频。"),
          },
        },
        omit: ["ratio", "duration"],
        fixed: { omni_reference_task_type: "edit", ratio: "adaptive", duration: -1 },
        checks: [count({ type: "text" }, 1, 1, "text prompts"), count({ role: "reference_video" }, 1, v.maxVideos, "reference videos"), ...referenceLimits.slice(1)],
        example: {
          content: [
            { type: "text", text: "把 @视频1 里的人物衣服改成红色" },
            { type: "video_url", video_url: { url: ex("source.mp4") }, role: "reference_video" },
          ],
        },
      },
      extend: {
        summary: "视频延长：在已有视频之前或之后续写，输出宽高比跟随原视频。",
        when: "把已有视频往前或往后延长时用。提示词要写明延长意图（向前 / 向后延长、延续、续写），并用 @视频1 指明要延长的视频。",
        input: {
          required: ["content"],
          properties: {
            content: content(referenceItems, 2, maxReference, "1 个文本提示词（写明延长意图）+ 至少 1 个 role=reference_video 的待延长视频，可再加参考图片 / 音频。"),
          },
        },
        omit: ["ratio"],
        fixed: { omni_reference_task_type: "extend", ratio: "adaptive" },
        checks: [count({ type: "text" }, 1, 1, "text prompts"), count({ role: "reference_video" }, 1, v.maxVideos, "reference videos"), ...referenceLimits.slice(1)],
        example: {
          content: [
            { type: "text", text: "向后延长 @视频1，镜头跟随人物走出房间" },
            { type: "video_url", video_url: { url: ex("source.mp4") }, role: "reference_video" },
          ],
          duration: 8,
        },
      },
    },

    output: {
      type: "object",
      required: ["video_url"],
      properties: {
        video_url: { type: "string", description: "视频链接：24 小时有效，最多下载 100 次，请及时转存。" },
        last_frame_url: { type: "string", description: "尾帧图链接（return_last_frame=true 时），24 小时有效。" },
        duration: { type: "number", description: "视频时长（秒，按 帧数/24 向下取整）。" },
        ratio: { type: "string" },
        resolution: { type: "string" },
        framespersecond: { type: "integer" },
        generate_audio: { type: "boolean" },
        output_format: { type: "string" },
        model: { type: "string", description: "实际使用的模型版本。" },
        usage: {
          type: "object",
          description: "用量：completion_tokens 即计费 token（低于最低用量时按最低用量返回）。",
          properties: { completion_tokens: { type: "integer" }, total_tokens: { type: "integer" } },
          additionalProperties: true,
        },
      },
    },

    execution: {
      driver: "http",
      submit: {
        method: "POST",
        url: `{{config.BASE_URL}}${TASKS_PATH}`,
        headers: auth,
        body: {
          model: v.model,
          content: "{{input.content}}",
          resolution: "{{input.resolution?}}",
          ratio: "{{input.ratio?}}",
          duration: "{{input.duration?}}",
          generate_audio: "{{input.generate_audio?}}",
          watermark: "{{input.watermark?}}",
          output_format: "{{input.output_format?}}",
          return_last_frame: "{{input.return_last_frame?}}",
          priority: "{{input.priority?}}",
          safety_identifier: "{{input.safety_identifier?}}",
          omni_reference_task_type: "{{input.omni_reference_task_type?}}",
        },
      },
      poll: { method: "GET", url: `{{config.BASE_URL}}${TASKS_PATH}/{{remoteId}}`, headers: auth, intervalMs: 10_000, backoff: 1.5, maxIntervalMs: 60_000 },
      cancel: { method: "DELETE", url: `{{config.BASE_URL}}${TASKS_PATH}/{{remoteId}}`, headers: auth },
    },

    completion: {
      mode: "poll",
      remoteId: "$.id",
      status: {
        path: "$.status",
        map: { queued: "running", running: "running", succeeded: "succeeded", failed: "failed", expired: "failed", cancelled: "failed" },
      },
      result: {
        video_url: "$.content.video_url",
        last_frame_url: "$.content.last_frame_url",
        duration: "$.duration",
        ratio: "$.ratio",
        resolution: "$.resolution",
        framespersecond: "$.framespersecond",
        generate_audio: "$.generate_audio",
        output_format: "$.output_format",
        model: "$.model",
        usage: "$.usage",
      },
      error: "$.error.message",
    },

    policy: {
      // 按次计费、没有幂等键：结果不明一律 unknown，不重发
      idempotent: false,
      submitTimeoutMs: 60_000,
      pollTimeoutMs: 30_000,
      // 与上游 execution_expires_after 的缺省值（48 小时）对齐：上游没结束之前不在本地判超时，避免“本地失败、上游照常出片计费”
      deadlineMs: 48 * 3600_000,
    },

    rules: [
      {
        text: "文生、首帧、首尾帧、全模态参考是互斥的几种用法，不能混用（官方：3 种互斥场景）：所以各自是一个场景，content 里允许的 role 各不相同。",
        enforcedBy: "sdk",
        evidence: [DOCS.create, v.testFile],
      },
      {
        text: "首帧 / 首尾帧、视频编辑、视频延长只支持 ratio=adaptive，编辑还要求 duration=-1：这些场景里由 SDK 固定传入，调用方不能改。官方：不满足会异步报错 InvalidParameter.TaskTypeConstraint。",
        scenarios: ["first_frame", "first_last_frame", "edit", "extend"],
        enforcedBy: "sdk",
        evidence: [DOCS.guide, v.testFile],
      },
      {
        text: `参考素材上限：图片 ${v.maxImages} 张、视频 ${v.maxVideos} 个、音频 ${v.maxAudios} 段；分辨率只有 ${v.resolutions.join(" / ")}。`,
        fields: ["content", "resolution"],
        enforcedBy: "sdk",
        evidence: [DOCS.guide, v.testFile],
      },
      {
        text: "edit / extend 场景里显式传 omni_reference_task_type，参数不合法时提交即报错（同步），而不是排队后才失败；但模型仍会按提示词判断任务类型，提示词没写明编辑 / 延长意图时会异步报错 InvalidParameter.TaskTypeMismatch。",
        scenarios: ["edit", "extend"],
        enforcedBy: "upstream",
        evidence: [DOCS.guide],
      },
      {
        text: "视频编辑的待编辑视频必须 4–30 秒；参考视频、参考音频各自合计不超过 30 秒。SDK 不检查媒体时长，只有上游会拦。",
        fields: ["content"],
        enforcedBy: "upstream",
        evidence: [DOCS.create],
      },
      {
        text: "不支持直接上传含真人人脸的参考图 / 视频（会被拒：…PrivacyInformation）。可用本账号 30 天内由 Seedance 2.x 生成的含人脸视频、平台预置虚拟人像（asset://）或已授权的真人素材。",
        enforcedBy: "upstream",
        evidence: [DOCS.create, DOCS.errors],
      },
      {
        text: "取消只对排队中（queued）的任务有效；运行中的任务无法取消，会继续执行并计费。",
        enforcedBy: "upstream",
        evidence: [DOCS.cancel],
      },
      {
        text: "首帧图片的 role 在官方接口里可以不填，这里要求显式写 role=first_frame，避免和参考图混淆。",
        scenarios: ["first_frame"],
        enforcedBy: "sdk",
        evidence: [v.testFile],
      },
      "暂未纳入：样片模式（draft）、联网搜索工具（tools）、回调（callback_url）、自定义任务超时（execution_expires_after）。需要时作为新字段或新场景加入。",
    ],

    errors: [
      { id: "real-person", match: { contains: "PrivacyInformation" }, hint: "参考图或视频里可能有真人人脸，平台不接受。换成本账号 30 天内由 Seedance 生成的人像视频、预置虚拟人像（asset://），或已授权的真人素材。", nextAction: "fix_input" },
      { id: "sensitive-content", match: { contains: "SensitiveContentDetected" }, hint: "输入或生成内容未通过内容安全审核（错误码里的 Input/Output 指出是输入还是输出）。修改提示词或素材后重试。", nextAction: "fix_input" },
      { id: "task-type-constraint", match: { contains: "TaskTypeConstraint" }, hint: "参数与模型判定的任务类型不兼容：首帧 / 首尾帧、编辑、延长只支持 ratio=adaptive，编辑还要求 duration=-1、待编辑视频 4–30 秒。按报错里的 Issues 修改。", nextAction: "fix_input" },
      { id: "task-type-mismatch", match: { contains: "TaskTypeMismatch" }, hint: "模型按提示词判定的任务类型与所选场景不一致：编辑要写“修改 / 替换 / 删除 / 增加”等编辑意图，延长要写“向前 / 向后延长、续写”，并用 @视频1 指明目标视频。", nextAction: "fix_input" },
      { id: "model-not-open", match: { contains: "ModelNotOpen" }, hint: "当前账号还没开通该模型：到方舟控制台开通管理开通（Seedance 2.5 系列要求余额 > 200 元或购买资源包）。", nextAction: "ask_user", retryable: false },
      { id: "account-overdue", match: { contains: "AccountOverdueError" }, hint: "账号欠费，到火山引擎费用中心充值后再试。", nextAction: "ask_user", retryable: false },
      { id: "rate-limited", match: { status: 429 }, hint: "触发方舟限流（RPM / TPM）。SDK 已按 Retry-After 退避，仍失败请稍后再试或申请提高配额。", nextAction: "wait" },
      { id: "auth", match: { status: [401, 403] }, hint: "API Key 无效或没有权限：检查 ARK_API_KEY，确认 Key 与模型属于同一账号和地域。", nextAction: "ask_user" },
      { id: "outcome-unknown", match: { status: [500, 502, 503, 504] }, hint: "结果不明：任务可能已经创建并会计费。不要重新提交；到方舟控制台按时间查找任务，确认后用 resolve() 给结论（有任务就 track 接上）。" },
    ],

    "x-billing": {
      paid: true,
      unit: "token",
      notes: ["usage.completion_tokens 即计费 token；有最低用量，不足按最低用量计", "取消只对排队中的任务有效"],
    },
    "x-model": v.model,
  });
}
