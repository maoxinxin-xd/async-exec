import { CAPABILITY_SCHEMA_URL, defineCapability } from "../../src/index.js";

/**
 * 【已归档】这是早期验证 SDK 时、经 Cindy LLM 网关调用 Seedream 5.0 pro 的定义，不再维护，也不随能力目录发布。
 * 直连火山方舟官方接口的现行定义见 capabilities/image.seedream-5-pro/。这里保留它，是因为它带有真实调用的固件，
 * SDK 的回归测试（test/seedream-gateway.test.ts）仍以它为样本。
 *
 * 能力：Seedream 5.0 pro —— 文生图 / 图生图 / 多图融合、图层拆分、图生透明（RGBA）。
 *
 * 协议：火山方舟原生 Images API（POST …/api/v3/images/generations），经 Cindy LLM 网关原生透传前缀 /volcengine 访问。
 * 依据：官方接口文档 + 2026-12-01 对网关的实测（见 capabilities/README.md 的「网关实测规则」）。
 *
 * 结构：三个场景，各自一份扁平的入参 Schema（没有 allOf / if / then）。
 *   - 场景里没声明的字段就是不允许（严格模式）。“图层拆分不能传 background”不用写规则——layers 场景里根本没有这个字段。
 *   - `fixed` 由 SDK 自动合入：调用方说“我要图层拆分”即可，不用也不能自己带 layer_decomposition。
 *   - 调用地址：`image.seedream-5-pro#generate` / `#layers` / `#rgba`。
 *
 * 不在任何场景里（传了会被严格拒绝）：
 *   - 组图 sequential_image_generation*、流式 stream、tools —— 网关直接拦截（4000001）
 *   - guidance_scale —— 上游明确“当前模型不支持”
 *   - layer_decomposition_options —— 仅 5.5 支持，pro 上上游报错
 *   - seed —— 官方 5.x 文档未列，上游会静默忽略，收进来只会制造“以为生效”的错觉
 * 密钥：Authorization 使用 {{secret.CINDY_LLM_API_KEY}}，由 SecretProvider 提供，不落库。
 * 配置：base URL 通过 {{config.BASE_URL}} 注入，缺省为 Cindy LLM 网关。
 */

export const SEEDREAM_5_PRO_MODEL = "bytedance-seed/seedream-5-pro";
export const DEFAULT_BASE_URL = "https://llm-api.cindy.com.cn";
export const IMAGES_PATH = "/volcengine/api/v3/images/generations";
export const GATEWAY_URL = `${DEFAULT_BASE_URL}${IMAGES_PATH}`;
export const CAPABILITY_ID = "image.seedream-5-pro.cindy-gateway";

const TIERS = ["1K", "1.5K", "2K"];

/** pro 总像素 [1280x720, 2048x2048x1.1025]、宽高比 [1/16, 16]（算术约束，由 checks 承担） */
const PIXELS = { min: 921_600, max: 4_624_220, ratio: [1 / 16, 16] as [number, number] };

// ───────────── 可复用的字段定义（TS 里的常量；定义本身仍是纯数据） ─────────────

const IMAGE_DOC =
  "参考图：公网可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，单边>14px，≤30MB，总像素 196–36M。";

/** 字符串或字符串数组：minLength 只约束字符串，items/minItems/maxItems 只约束数组，所以不需要 oneOf */
const images = (max: number, doc: string) => ({
  type: ["string", "array"],
  minLength: 1,
  items: { type: "string", minLength: 1 },
  minItems: 1,
  maxItems: max,
  description: doc,
});

const SIZE_FREE = {
  type: "string",
  pattern: "^(1K|1\\.5K|2K|[1-9][0-9]{2,4}x[1-9][0-9]{2,4})$",
  description:
    "输出尺寸：档位 `1K`/`1.5K`/`2K`（推荐，并在 prompt 里描述比例；缺省 2K），或 `宽x高` 像素（总像素 1280x720–约 4.62M、宽高比 1/16–16，两种写法不可混用）。网关不接受 `4K`、`auto`。",
};

export const seedream5Pro = defineCapability({
  $schema: CAPABILITY_SCHEMA_URL,
  schemaVersion: 1,
  id: CAPABILITY_ID,
  version: "3",
  status: "deprecated",
  tags: ["image", "seedream", "volcengine"],
  description:
    "【已归档：经 Cindy LLM 网关的验证版，现行直连定义见 image.seedream-5-pro】Seedream 5.0 pro：文生图、单图生图、多图（2–10）融合、图层拆分（底图 + 最多 16 层）、图生透明 RGBA。" +
    "交互编辑（用坐标/框选/箭头指定编辑位置）通过在输入图上标注或在 prompt 里描述实现，不需要额外字段。同步返回，图片 URL 24 小时有效。",

  // ───────────────────────── 部署期配置 ─────────────────────────
  config: {
    BASE_URL: {
      type: "string",
      default: DEFAULT_BASE_URL,
      // http(s)://host[:port][/prefix]，不能以 / ? # 结尾（路径由 Schema 自己拼）
      pattern: "^https?://[^\\s?#]*[^\\s/?#]$",
      description: "网关根地址，如 https://llm-api.cindy.com.cn；不要带结尾斜杠或查询串。",
    },
  },

  // ───────────────────────── 密钥声明（值永远不在定义里，只在发请求时从 SecretProvider 取） ─────────────────────────
  secrets: {
    CINDY_LLM_API_KEY: { description: "Cindy LLM 网关的 API Key（在网关里申请）。" },
  },

  // ───────────────────────── 共享入参（各场景在此基础上增量） ─────────────────────────
  input: {
    type: "object",
    description: "官方请求体中各场景共有的字段。未声明的字段一律拒绝（上游会静默忽略未知字段，所以这里宁可报错）。",
    properties: {
      model: {
        type: "string",
        enum: [SEEDREAM_5_PRO_MODEL],
        default: SEEDREAM_5_PRO_MODEL,
        description: "模型 ID（网关侧 ID）。上游实际模型：doubao-seedream-5-0-pro-260628。",
      },
      optimize_prompt_options: {
        type: "object",
        description: "提示词优化配置。",
        properties: {
          mode: { type: "string", enum: ["standard", "fast"], default: "standard", description: "standard：质量更高、耗时较长；fast：更快，效果略低。" },
        },
      },
      output_format: {
        type: "string",
        enum: ["png", "jpeg"],
        description: "输出格式，pro 缺省 jpeg。图层拆分时仅控制底图，图层恒为 png。",
      },
      response_format: {
        type: "string",
        enum: ["url", "b64_json"],
        default: "url",
        description: "url：24 小时有效的下载链接，请及时转存；b64_json：Base64（体积大）。",
      },
      watermark: {
        type: "boolean",
        default: false,
        description: "是否在右下角加「AI 生成」水印。官方缺省为 true，此处缺省 false。",
      },
      safety_identifier: {
        type: "string",
        pattern: "^[\\x21-\\x7E]{1,64}$",
        description: "终端用户唯一标识（≤64 位可见 ASCII），建议传用户 ID/邮箱的哈希，勿传明文隐私。接口会原样回传。",
      },
    },
  },

  // ───────────────────────── 场景 ─────────────────────────
  scenarios: {
    generate: {
      summary: "文生图、单图生图、多图（最多 10 张）融合。",
      when: "要凭文字生成新图，或以 1–10 张参考图为依据重绘/融合/改风格时用。要拆图层用 layers；要透明背景的输出用 rgba。",
      input: {
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            minLength: 1,
            description: "提示词（必填）。中文建议 ≤300 字，英文建议 ≤600 词；支持中英及多语种。",
          },
          image: images(10, `${IMAGE_DOC} 最多 10 张；不传即文生图。`),
          size: SIZE_FREE,
          background: { type: "string", enum: ["opaque"], description: "不透明（缺省即如此），无需传。要透明输出请用 rgba 场景。" },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", ...PIXELS }],
      example: { prompt: "一只戴着红色围巾的橘猫坐在雪地里，电影感光线", size: "1K" },
    },

    layers: {
      summary: "把一张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（pro 最多 16 层）。",
      when: "要把一张现成的图分解成可单独编辑的元素（主体、文字、背景…）时用。需要恰好 1 张输入图；不是生成新图。",
      fixed: { layer_decomposition: true },
      input: {
        required: ["image"],
        properties: {
          prompt: { type: "string", minLength: 1, description: "说明想怎么拆（可选）。不传则自动识别并拆分主要元素。" },
          image: images(1, `${IMAGE_DOC} 必须恰好 1 张；图层拆分要求 png/jpeg，总像素 512×512–6000×6000。`),
          size: {
            type: "string",
            enum: TIERS,
            description: "只能用档位 `1K`/`1.5K`/`2K`；不传则按输入图尺寸输出。网关不接受 `auto` 和 `宽x高`。",
          },
        },
      },
      example: { image: "https://example.com/input.png", size: "1K", prompt: "把主体、文字和背景分成独立图层" },
    },

    rgba: {
      summary: "图生透明：以 1 张带透明通道的图为输入，输出带透明通道（RGBA）的 PNG。",
      when: "要得到带透明背景的图（贴纸、图标、抠好的素材）时用。pro 不支持纯文生 RGBA，必须给 1 张带透明通道的输入图。",
      fixed: { background: "transparent" },
      input: {
        required: ["prompt", "image"],
        properties: {
          prompt: { type: "string", minLength: 1, description: "提示词（必填）。" },
          image: images(1, `${IMAGE_DOC} 必须恰好 1 张，且必须带透明通道（SDK 无法检查，由上游校验）。`),
          size: SIZE_FREE,
          output_format: { type: "string", enum: ["png"], description: "只能是 png（透明通道需要）；不传则上游自动使用 png。" },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", ...PIXELS }],
      example: { prompt: "把这个红色圆形变成带高光的红色玻璃球，保持透明背景", image: "https://example.com/rgba-input.png", size: "1K" },
    },
  },

  // ───────────────────────── 规则（带证据；fields 必须是场景里真实存在的字段） ─────────────────────────
  rules: [
    { text: "组图（sequential_image_generation*）、流式（stream）、tools 不可用：网关直接拦截（4000001）。这些字段不在任何场景里，传了会被本地拒绝。", enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "guidance_scale 不被当前模型支持，layer_decomposition_options 仅 5.5 支持：这两个字段不在任何场景里。", enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "未知字段（如 seed）会被上游静默忽略而不是报错，所以本地一律拒绝，避免“以为生效”。", enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "图层拆分必须恰好 1 张输入图（上游：requires exactly one input image）。", scenarios: ["layers"], fields: ["image"], enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "图层拆分的 size 只能用档位 1K / 1.5K / 2K：网关不接受 auto，上游不接受显式宽x高；不传则按输入图尺寸输出。", scenarios: ["layers"], fields: ["size"], enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "size 不接受 4K、auto，也不接受超出像素上限（约 4.62M）或宽高比超出 1/16–16 的 宽x高；这类请求在本地被拦下，不会发出。", scenarios: ["generate", "rgba"], fields: ["size"], enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts", "test/scenarios.test.ts"] },
    { text: "image 最多 10 张（网关：image supports at most 10 input images）。", scenarios: ["generate"], fields: ["image"], enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "generate 场景里 background 只能是 opaque（缺省即如此）；要透明输出请用 rgba 场景。", scenarios: ["generate"], fields: ["background"], enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "图生透明必须恰好 1 张输入图，pro 不支持纯文生 RGBA（上游：transparent background requires exactly one input image）。", scenarios: ["rgba"], fields: ["image"], enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
    { text: "图生透明的输入图必须带透明通道；SDK 无法检查图片内容，只有上游会判断。", scenarios: ["rgba"], fields: ["image"], enforcedBy: "upstream", verified: "2026-12-01", evidence: [`archive/image.seedream-5-pro.cindy-gateway/fixtures/rgba.json`] },
    { text: "图生透明时 output_format 只能是 png（jpeg 会被上游拒绝）；不传则上游自动使用 png。", scenarios: ["rgba"], fields: ["output_format"], enforcedBy: "sdk", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts", "archive/image.seedream-5-pro.cindy-gateway/live.ts"] },
    { text: "图层拆分的用量（usage）不能按各图尺寸推算：实测约等于“每张按整张画布计”，对账以返回的 usage 为准。", scenarios: ["layers"], enforcedBy: "none", verified: "2026-12-01", evidence: ["archive/image.seedream-5-pro.cindy-gateway/fixtures/layers.json"] },
    { text: "图层拆分偶发失败：同一类图可能一次成功、一次 400（image content could not be processed）。未计费，换图或稍后重试即可。", scenarios: ["layers"], enforcedBy: "none", verified: "2026-12-01", evidence: ["test/seedream-gateway.test.ts"] },
  ],

  // ───────────────────────── 错误目录：只注释（hint / nextAction），不改错误码与重试逻辑；按顺序，第一个命中的生效 ─────────────────────────
  errors: [
    { id: "layers-image-not-processable", match: { status: 400, contains: "could not be processed for layer decomposition" }, scenarios: ["layers"], hint: "上游偶发无法处理这张图，没有计费。换一张图，或稍后用同一张图再试一次。", nextAction: "retry", retryable: true },
    { id: "image-download-failed", match: { status: 400, contains: "Error while downloading" }, hint: "上游下载不了这张参考图：请确认 image 是公网可访问的 URL（不是内网/本地地址，也没有过期）；或改用 data URL。没有计费。", nextAction: "fix_input" },
    { id: "gateway-size-not-supported", match: { status: 400, contains: "size is not supported" }, hint: "尺寸被网关拦截：只能用 1K / 1.5K / 2K 档位，或总像素在 1280x720 到约 4.62M、宽高比在 1/16–16 之间的 宽x高；不支持 4K 和 auto。", nextAction: "fix_input" },
    { id: "gateway-too-many-images", match: { status: 400, contains: "at most 10 input images" }, hint: "输入图最多 10 张。", nextAction: "fix_input" },
    { id: "needs-exactly-one-image", match: { status: 400, contains: "exactly one input image" }, hint: "图层拆分和图生透明都必须恰好 1 张输入图。", nextAction: "fix_input" },
    { id: "transparent-needs-png", match: { status: 400, contains: "must be png when background is transparent" }, hint: "透明输出只能是 png，请去掉 output_format 或设为 png。", nextAction: "fix_input" },
    { id: "native-route-not-enabled", match: { status: 400, contains: "model-bound resource" }, hint: "网关尚未为这把密钥/这个模型开通原生通道，请联系网关管理员。不要重试。", nextAction: "ask_user", retryable: false },
    { id: "auth", match: { status: [401, 403] }, hint: "密钥无效或没有权限，请检查 CINDY_LLM_API_KEY。", nextAction: "ask_user" },
    { id: "rate-limited", match: { status: 429 }, hint: "触发限流（默认 50 IPM）。SDK 已按 Retry-After 退避重试，仍失败请稍后再试。", nextAction: "wait" },
    { id: "outcome-unknown-5xx", match: { status: [500, 502, 503, 504] }, hint: "结果不明：上游可能已经接单并计费。不要重新提交；请先到上游核对用量，再用 SDK 的 resolve() 给这个任务一个结论（成功 / 确认没执行）。" },
  ],

  // ───────────────────────── 验证状态 ─────────────────────────
  verified: {
    date: "2026-12-01",
    notes: "generate / rgba / layers 三个场景均用真实原生调用验证通过；规则逐条经不计费的探针请求确认。",
    evidence: [
      "archive/image.seedream-5-pro.cindy-gateway/fixtures/text2image.json",
      "archive/image.seedream-5-pro.cindy-gateway/fixtures/rgba.json",
      "archive/image.seedream-5-pro.cindy-gateway/fixtures/layers.json",
      "archive/image.seedream-5-pro.cindy-gateway/live.ts",
      "test/seedream-gateway.test.ts",
    ],
  },

  // ───────────────────────── 开发者自定义字段（x-）：SDK 原样保留、不解释 ─────────────────────────
  "x-billing": {
    paid: true,
    unit: "image",
    notes: ["普通生图/RGBA：output_tokens = Σ(宽×高)/256", "图层拆分：以返回的 usage 为准，最多 1 张底图 + 16 层"],
  },

  // ───────────────────────── 响应（非流式） ─────────────────────────
  output: {
    type: "object",
    required: ["data"],
    properties: {
      created: { type: "integer", description: "请求创建时间，Unix 秒。" },
      model: { type: "string", description: "上游实际模型 ID，如 doubao-seedream-5-0-pro-260628。" },
      safety_identifier: { type: "string" },
      data: {
        type: "array",
        minItems: 1,
        description: "输出图片。图层拆分时：data[0] 为底图（z_index=0，无 bounding_box），其后为图层（z_index 从 1 递增，越大越靠上）。",
        items: {
          type: "object",
          properties: {
            url: { type: ["string", "null"], description: "response_format=url 时的下载链接，24 小时内有效。" },
            b64_json: { type: ["string", "null"] },
            size: { type: "string", description: "实际宽高，如 1248x832。" },
            output_format: { type: ["string", "null"], enum: ["png", "jpeg", null] },
            background: { type: ["string", "null"], enum: ["transparent", "opaque", null], description: "实际透明度类型。" },
            // —— 图层拆分 ——
            z_index: { type: "integer", description: "叠放顺序。底图 0，图层从 1 起。" },
            name: { type: "string", description: "图层名称（模型生成，来自不可信的模型输出）。" },
            description: { type: "string", description: "图层描述（模型生成，来自不可信的模型输出）。" },
            bounding_box: {
              type: "object",
              description: "图层在输出底图坐标系中的边界框；底图不返回。",
              properties: {
                absolute: { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4, description: "[left, top, right, bottom] 像素，左上角为 (0,0)。还原图层优先用它。" },
                normalized: { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4, description: "同上，换算到 [0,1000]。可还原到任意尺寸的画布。" },
              },
            },
          },
        },
      },
      usage: {
        type: "object",
        description: "用量。计费：仅对成功生成的图片按张计；普通生图 output_tokens = Σ(宽×高)/256；图层拆分的用量不能按尺寸推算，以 usage 为准。",
        properties: {
          generated_images: { type: "integer" },
          input_images: { type: "integer" },
          output_tokens: { type: "integer" },
          total_tokens: { type: "integer" },
        },
      },
    },
  },

  // ───────────────────────── 执行方式（driver 目前只有 http） ─────────────────────────
  execution: {
    driver: "http",
    submit: {
      method: "POST",
      url: `{{config.BASE_URL}}${IMAGES_PATH}`,
      headers: { Authorization: "Bearer {{secret.CINDY_LLM_API_KEY}}" },
      body: "{{input}}", // 入参即官方请求体（默认值已补全，场景 fixed 已合入）
    },
  },

  completion: {
    mode: "sync",
    // 结果取整个响应体：图层拆分要用到 data[] 里的全部字段，还要保留 usage 以便对账
  },

  // ───────────────────────── 策略 ─────────────────────────
  policy: {
    // 生成接口收费，且网关未声明幂等键：结果不明时不重发
    idempotent: false,
    // 同步接口；单图约 15–20s，图生图/RGBA 约 60s，图层拆分最多 17 张
    submitTimeoutMs: 180_000,
    deadlineMs: 200_000,
    concurrency: 5,
    // 仅在 429 与“确定没发出去”时重试
    maxSubmitAttempts: 3,
  },
});

export default seedream5Pro;
