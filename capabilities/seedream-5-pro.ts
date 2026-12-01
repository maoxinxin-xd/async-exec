import { defineCapability } from "../src/index.js";

/**
 * 能力：Seedream 5.0 pro —— 文生图、单图生图、多图融合、图层拆分、图生透明（RGBA）。
 *
 * 协议：火山方舟原生 Images API（POST …/api/v3/images/generations），经 Cindy LLM 网关原生透传前缀 /volcengine 访问。
 * 依据：官方接口文档 + 2026-12-01 对网关的实测（见 capabilities/README.md 的「网关实测规则」）。
 *
 * 不在入参里（传了会被严格拒绝）：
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

const TIERS = ["1K", "1.5K", "2K"] as const;

/** `宽x高`。pro 总像素 [1280x720, 2048x2048x1.1025]、宽高比 [1/16,16] 无法用 JSON Schema 表达，网关/上游校验（400，不计费）。 */
const WXH = "^[1-9][0-9]{2,4}x[1-9][0-9]{2,4}$";

/** 恰好 1 张图：字符串，或只含 1 个元素的数组 */
const SINGLE_IMAGE = {
  oneOf: [
    { type: "string", minLength: 1 },
    { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 1 },
  ],
};

export const seedream5Pro = defineCapability({
  id: "image.seedream-5-pro",
  version: "1",
  description:
    "Seedream 5.0 pro：文生图、单图生图、多图（2–10）融合、图层拆分（底图 + 最多 16 层）、图生透明 RGBA（须恰好 1 张带透明通道的输入图）。" +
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

  // ───────────────────────── 入参（= 官方请求体） ─────────────────────────
  input: {
    type: "object",
    description: "官方请求体。未声明的字段一律拒绝（上游会静默忽略未知字段，所以这里宁可报错）。",
    properties: {
      model: {
        type: "string",
        enum: [SEEDREAM_5_PRO_MODEL],
        default: SEEDREAM_5_PRO_MODEL,
        description: "模型 ID（网关侧 ID）。上游实际模型：doubao-seedream-5-0-pro-260628。",
      },
      prompt: {
        type: "string",
        minLength: 1,
        description:
          "提示词。图片生成场景必填；图层拆分场景可选（不传则自动识别并拆分主要元素，最多 16 层）。中文建议 ≤300 字，英文建议 ≤600 词；支持中英及多语种。",
      },
      image: {
        description:
          "参考图：公网可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。" +
          "生图场景最多 10 张（jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，单边>14px，≤30MB，总像素 196–36M）；" +
          "图层拆分、图生透明 RGBA 场景必须恰好 1 张（图层拆分：png/jpeg，总像素 512×512–6000×6000；RGBA：输入图必须带透明通道）。",
        oneOf: [
          { type: "string", minLength: 1 },
          { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 10 },
        ],
      },
      layer_decomposition: {
        type: "boolean",
        description:
          "图层拆分开关。true：把单张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（pro 最多 16 层）；任一图层失败则整体失败。" +
          "须恰好 1 张 image；不可同时传 background；size 只能用档位。不传即为图片生成模式。",
      },
      size: {
        type: "string",
        description:
          "输出尺寸。生图：档位 `1K`/`1.5K`/`2K`（推荐，并在 prompt 里描述比例；缺省 2K）或 `宽x高` 像素（总像素 1280x720–2048x2048x1.1025≈4.62M、宽高比 1/16–16；两种写法不可混用）。" +
          "图层拆分：只能用档位 `1K`/`1.5K`/`2K`（不传则按输入图尺寸 auto 输出；网关不接受显式传 `auto`，也不接受 `宽x高`）。",
        anyOf: [{ enum: [...TIERS] }, { pattern: WXH }],
      },
      optimize_prompt_options: {
        type: "object",
        description: "提示词优化配置。",
        properties: {
          mode: {
            type: "string",
            enum: ["standard", "fast"],
            default: "standard",
            description: "standard：质量更高、耗时较长；fast：更快，效果略低。",
          },
        },
      },
      output_format: {
        type: "string",
        enum: ["png", "jpeg"],
        description: "输出格式，pro 缺省 jpeg。图层拆分时仅控制底图，图层恒为 png。background=transparent 时必须为 png。",
      },
      background: {
        type: "string",
        enum: ["transparent", "opaque"],
        description:
          "透明通道：transparent 输出带透明通道的 RGBA 图；opaque（缺省）输出不透明图。pro 上 transparent 仅支持图生图：须恰好 1 张带透明通道的输入图，不支持纯文生 RGBA，且 output_format 须为 png。图层拆分场景不可传。",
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
    // 条件约束（JSON Schema allOf + if/then）。拿不动的（像素总量、宽高比、输入图是否带透明通道）交给网关/上游。
    allOf: [
      {
        if: { properties: { layer_decomposition: { const: true } }, required: ["layer_decomposition"] },
        then: {
          required: ["image"],
          properties: {
            image: SINGLE_IMAGE,
            size: { enum: [...TIERS] },
            background: false,
          },
        },
        else: { required: ["prompt"] },
      },
      {
        // 图生透明：恰好 1 张输入图，且输出必须 png
        if: { properties: { background: { const: "transparent" } }, required: ["background"] },
        then: {
          required: ["image"],
          properties: { image: SINGLE_IMAGE, output_format: { const: "png" } },
        },
      },
    ],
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
            name: { type: "string", description: "图层名称（模型生成）。" },
            description: { type: "string", description: "图层描述（模型生成）。" },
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
        description: "用量。计费：仅对成功生成的图片按张计；output_tokens = Σ(宽×高)/256（1248x832=4056，2048x2048=16384）。",
        properties: {
          generated_images: { type: "integer" },
          input_images: { type: "integer" },
          output_tokens: { type: "integer" },
          total_tokens: { type: "integer" },
        },
      },
    },
  },

  // ───────────────────────── HTTP ─────────────────────────
  http: {
    submit: {
      method: "POST",
      url: `{{config.BASE_URL}}${IMAGES_PATH}`,
      headers: { Authorization: "Bearer {{secret.CINDY_LLM_API_KEY}}" },
      body: "{{input}}", // 入参即官方请求体（默认值已补全）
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
    // 同步接口；单图约 15–20s，图层拆分最多 17 张，耗时更长
    submitTimeoutMs: 180_000,
    deadlineMs: 200_000,
    concurrency: 5,
    // 仅在 429 与“确定没发出去”时重试
    maxSubmitAttempts: 3,
  },
});
