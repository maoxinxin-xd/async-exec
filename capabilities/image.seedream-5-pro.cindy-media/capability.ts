import { CAPABILITY_SCHEMA_URL, defineCapability } from "../../src/core.js";

/**
 * 能力：Seedream 5.0 pro —— 经 Cindy 插件宿主的媒体直调（driver: cindy-media）。
 *
 * 与 capabilities/image.seedream-5-pro（driver: http，直连网关）是**两份独立的定义**：
 * 虽然宿主背后走的是同一个网关，但这是另一种执行方式，契约以 Cindy 通道自己的 Guide 为准：
 *   - model 由能力定义给出、由宿主注入，**不在 body 里**；
 *   - 网关地址、凭证、计费都由宿主管理——所以这里**没有** BASE_URL 配置、**没有**密钥声明；
 *   - 只能用 Guide 允许的字段（additionalProperties:false），图层拆分、透明背景等原生字段在这条通道上不可用。
 * Guide：Cindy 官方，revision 2026-08-11.2（经 Core media prepare 取得）。
 * 只能在 Cindy 插件里运行：插件清单需声明 "cindy": { "models": ["media_request"] } 并经用户安装审批。
 */

export const MODEL = "bytedance-seed/seedream-5-pro";
export const CAPABILITY_ID = "image.seedream-5-pro.cindy-media";

const SIZE = {
  type: "string",
  pattern: "^(1K|1\\.5K|2K|[1-9][0-9]{2,4}x[1-9][0-9]{2,4})$",
  description: "输出尺寸：档位 1K / 1.5K / 2K（缺省 2K，比例在 prompt 里描述），或 宽x高 像素（总像素 1280x720–约 4.62M、宽高比 1/16–16）。",
};

export const seedream5ProCindyMedia = defineCapability({
  $schema: CAPABILITY_SCHEMA_URL,
  schemaVersion: 1,
  id: CAPABILITY_ID,
  version: "1",
  status: "experimental",
  tags: ["image", "seedream", "cindy-media"],
  description:
    "Seedream 5.0 pro，经 Cindy 插件宿主的媒体直调：文生图、单图生图、多图（2–10）融合。使用当前 Cindy 账号的模型额度；网关、凭证与计费由宿主管理。同步返回，图片 URL 24 小时有效。",

  // 共享入参为空：只有一种用法，全部字段在 generate 场景里
  input: { type: "object", description: "Cindy 通道 Guide 规定的请求体（model 由宿主注入，不在这里）。未声明的字段一律拒绝。", properties: {} },

  scenarios: {
    generate: {
      summary: "文生图、单图生图、多图（最多 10 张）融合。",
      when: "需要用当前 Cindy 账号额度生成图片时用；不需要自己管网关地址和密钥。图层拆分 / 透明背景在这条通道上不可用。耗时：文生图约 20 秒，带参考图约 1 分钟。",
      input: {
        required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1, description: "提示词（必填）。中文建议 ≤300 字，英文建议 ≤600 词。" },
          image: {
            type: ["string", "array"],
            minLength: 1,
            items: { type: "string", minLength: 1 },
            minItems: 1,
            maxItems: 10,
            description: "参考图：公网可访问的 URL，或 data:image/<格式>;base64,<数据>。最多 10 张；不传即文生图。",
          },
          size: SIZE,
          output_format: { type: "string", enum: ["png", "jpeg"], description: "输出格式，缺省 jpeg。" },
          response_format: { type: "string", enum: ["url", "b64_json"], default: "url", description: "url：24 小时有效的链接（推荐）；b64_json：Base64（体积大）。" },
          watermark: { type: "boolean", default: false, description: "是否加「AI 生成」水印。官方缺省 true，此处缺省 false。" },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", min: 921_600, max: 4_624_220, ratio: [1 / 16, 16] }],
      example: { prompt: "一只戴着红色围巾的橘猫坐在雪地里，电影感光线", size: "1K" },
    },
  },

  // ───────────────────────── 规则：这条通道上的边界（证据见 fixtures/probes.json 与测试） ─────────────────────────
  rules: [
    { text: "宿主不按 Guide 白名单拦截字段：Guide 之外的原生字段（如 layer_decomposition）会被透传到上游。这不是这条通道承诺的行为，所以本能力只收 Guide 列出的字段，其余一律在本地拒绝。", enforcedBy: "sdk", verified: "2026-12-02", evidence: ["capabilities/image.seedream-5-pro.cindy-media/fixtures/probes.json", "test/cindy-media.test.ts"] },
    { text: "guidance_scale 虽在 Guide 里，但上游拒绝（not supported by the current model），因此不在场景里。", enforcedBy: "sdk", verified: "2026-12-02", evidence: ["capabilities/image.seedream-5-pro.cindy-media/fixtures/probes.json", "test/cindy-media.test.ts"] },
    { text: "组图（sequential_image_generation*）虽在 Guide 里，但网关拒绝（4000001），因此不在场景里。", enforcedBy: "sdk", verified: "2026-12-02", evidence: ["capabilities/image.seedream-5-pro.cindy-media/fixtures/probes.json", "test/cindy-media.test.ts"] },
    { text: "stream、tools、seed 不收：stream 只能是 false，tools 与 seed 在直连同一网关时分别被拒绝 / 静默忽略（2026-12-01），本通道未单独探测。", enforcedBy: "sdk", verified: "2026-12-02", evidence: ["test/cindy-media.test.ts"] },
    { text: "model 由能力定义给出、由宿主注入；请求体里不出现 model。网关地址、凭证与计费由宿主管理，所以本能力没有 config 和 secrets。", enforcedBy: "sdk", verified: "2026-12-02", evidence: ["test/cindy-media.test.ts"] },
    { text: "size 档位只定总像素，宽高比由模型按 prompt 决定（实测 1K 出 1248x832）。要固定比例请传 宽x高。", fields: ["size"], enforcedBy: "none", verified: "2026-12-02", evidence: ["capabilities/image.seedream-5-pro.cindy-media/fixtures/text2image.json"] },
    { text: "image 最多 10 张；size 不接受 4K / auto 和超出像素上限或宽高比 1/16–16 的 宽x高。", fields: ["image", "size"], enforcedBy: "sdk", verified: "2026-12-02", evidence: ["test/cindy-media.test.ts"] },
    { text: "只能在 Cindy 插件里运行：插件清单需声明 \"cindy\": { \"models\": [\"media_request\"] } 并经用户安装审批；否则宿主拒绝，任务以 CONFIG 失败。", enforcedBy: "gateway", verified: "2026-12-02", evidence: ["examples/cindy-plugin-seedream/smoke.mjs"] },
  ],

  // ───────────────────────── 错误目录：只注释，不改错误码与重试逻辑 ─────────────────────────
  errors: [
    { id: "image-download-failed", match: { status: 400, contains: "Error while downloading" }, hint: "上游下载不了这张参考图：请确认 image 是公网可访问的 URL（不是内网/本地地址，也没有过期），或改用 data URL。没有计费。", nextAction: "fix_input" },
    { id: "gateway-size-not-supported", match: { status: 400, contains: "size is not supported" }, hint: "尺寸被网关拦截：只能用 1K / 1.5K / 2K 档位，或总像素在 1280x720 到约 4.62M、宽高比在 1/16–16 之间的 宽x高。", nextAction: "fix_input" },
    { id: "gateway-too-many-images", match: { status: 400, contains: "at most 10 input images" }, hint: "输入图最多 10 张。", nextAction: "fix_input" },
    { id: "host-quota", match: { regex: "^(QUOTA|INSUFFICIENT|BALANCE|CREDIT)" }, hint: "当前 Cindy 账号的模型额度不足或不可用，请到 Cindy 里查看额度。", nextAction: "ask_user", retryable: false },
    { id: "host-auth", match: { regex: "^(AUTH|LOGIN|ACCOUNT)" }, hint: "Cindy 账号未登录或登录已失效，请在 Cindy 里重新登录后再试。", nextAction: "ask_user", retryable: false },
    { id: "rate-limited", match: { status: 429 }, hint: "触发限流。SDK 已退避重试，仍失败请稍后再试。", nextAction: "wait" },
    { id: "outcome-unknown", match: { status: [500, 502, 503, 504] }, hint: "结果不明：上游可能已经接单并计费。不要重新提交；先在 Cindy 里核对用量，再用 resolve() 给这个任务一个结论（成功 / 确认没执行）。" },
  ],

  // ───────────────────────── 验证状态 ─────────────────────────
  verified: {
    date: "2026-12-02",
    notes: "在 Cindy 0.1.155 上经插件 async-exec-seedream 真实生成：文生图 1K 约 18 秒；单图生图（公网 URL 参考图）1K 约 59 秒，usage.input_images=1，用量与文生图相同。字段边界经 4 次不计费探针确认。多图融合未在本通道实测。",
    evidence: ["capabilities/image.seedream-5-pro.cindy-media/fixtures/text2image.json", "capabilities/image.seedream-5-pro.cindy-media/fixtures/image2image.json", "capabilities/image.seedream-5-pro.cindy-media/fixtures/probes.json", "examples/cindy-plugin-seedream/smoke.mjs", "test/cindy-media.test.ts"],
  },

  output: {
    type: "object",
    required: ["data"],
    properties: {
      created: { type: "integer" },
      model: { type: "string", description: "上游实际模型 ID。" },
      data: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            url: { type: ["string", "null"], description: "24 小时有效的下载链接。" },
            b64_json: { type: ["string", "null"] },
            size: { type: "string" },
            output_format: { type: ["string", "null"] },
            background: { type: ["string", "null"] },
          },
        },
      },
      usage: { type: "object", description: "用量（上游原样返回）。" },
    },
  },

  execution: {
    driver: "cindy-media",
    submit: { operation: "image.generate", model: MODEL, body: "{{input}}" },
  },

  completion: { mode: "sync" },

  policy: {
    // 收费且宿主没有幂等键：结果不明不重发
    idempotent: false,
    submitTimeoutMs: 180_000,
    deadlineMs: 200_000,
    concurrency: 5,
    maxSubmitAttempts: 3,
  },
});

export default seedream5ProCindyMedia;
