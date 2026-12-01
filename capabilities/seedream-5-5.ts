import { defineCapability } from "../src/index.js";

/**
 * 能力：Seedream 5.5 文生图 / 图生图 / 多图融合 / 图层拆分 / 原生 RGBA。
 *
 * 协议：火山方舟原生 Images API（POST …/api/v3/images/generations），经 Cindy LLM 网关的原生透传前缀 /volcengine 访问。
 * 依据：Seedream 5.5 官方接口文档（2026-11）；网关通道行为见同目录 README 的“网关备注”。
 *
 * 5.5 不支持：组图（sequential_image_generation*）、流式（stream）、tools —— 这些字段不在入参里，传了会被严格拒绝。
 * 密钥：Authorization 使用 {{secret.CINDY_LLM_API_KEY}}，由 SecretProvider 提供，不落库。
 * 配置：base URL 通过 {{config.BASE_URL}} 注入（测试/生产环境不同），缺省为 Cindy LLM 网关；
 *       用 ExecutorOptions.config / capabilityConfig（或 envConfig("SEEDREAM_") 读 SEEDREAM_BASE_URL）覆盖。
 */

export const SEEDREAM_5_5_MODEL = "bytedance-seed/seedream-5-5";
export const DEFAULT_BASE_URL = "https://llm-api.cindy.com.cn";
export const IMAGES_PATH = "/volcengine/api/v3/images/generations";
/** 默认配置下的完整请求地址 */
export const GATEWAY_URL = `${DEFAULT_BASE_URL}${IMAGES_PATH}`;

const TIERS = ["1K", "1.5K", "2K"] as const;

/** `宽x高`。总像素 [1280x720, 2880x2880]、宽高比 [1/16,16] 无法用 JSON Schema 表达，交上游校验（返回 400，不计费）。 */
const WXH = "^[1-9][0-9]{2,4}x[1-9][0-9]{2,4}$";

export const seedream55 = defineCapability({
  id: "image.seedream-5-5",
  version: "1",
  description:
    "Seedream 5.5：文生图、单图生图、多图（2–10）融合、图层拆分（底图+最多 99 层，可选富文本 OCR）、原生 RGBA 透明图。同步返回，24 小时有效的图片 URL。",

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
    description: "官方请求体。未声明的字段一律拒绝。",
    properties: {
      model: {
        type: "string",
        enum: [SEEDREAM_5_5_MODEL],
        default: SEEDREAM_5_5_MODEL,
        description: "模型 ID（网关侧 ID）。",
      },
      prompt: {
        type: "string",
        minLength: 1,
        description:
          "提示词。图片生成场景必填；图层拆分场景可选（不传则自动识别并拆分所有主要元素）。中文建议 ≤300 字，英文建议 ≤600 词；支持中英及多语种。",
      },
      image: {
        description:
          "参考图：公网可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。生图场景最多 10 张（jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，单边>14px，≤30MB，总像素 196–36M）；" +
          "图层拆分场景必须且只能 1 张（png/jpeg，总像素 512×512–6000×6000）。",
        oneOf: [
          { type: "string", minLength: 1 },
          { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 10 },
        ],
      },
      layer_decomposition: {
        type: "boolean",
        default: false,
        description: "图层拆分开关。true：把单张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（最多 99 层）；任一图层失败则整体失败。",
      },
      layer_decomposition_options: {
        type: "object",
        description: "图层拆分配置，仅在 layer_decomposition 为 true 时允许传入。",
        properties: {
          max_images: {
            type: "integer",
            minimum: 2,
            maximum: 100,
            default: 30,
            description: "本次最多输出的图片总数（含底图）。请求会按该值预扣 IPM，实际不足时释放。值越大拆得越细。",
          },
          text_recognition: {
            type: "boolean",
            default: false,
            description: "是否对规整文字图层额外返回富文本 OCR（data[].text_recognition）。艺术字/手写体不返回。",
          },
        },
      },
      size: {
        type: "string",
        description:
          "输出尺寸。生图：档位 `1K`/`1.5K`/`2K`（推荐，并在 prompt 里描述比例；缺省 2K）或 `宽x高` 像素（总像素 1280x720–2880x2880、宽高比 1/16–16，两种写法不可混用）。" +
          "图层拆分：仅档位 `1K`/`1.5K`/`2K`/`auto`（缺省 auto，按输入图尺寸输出）。",
        anyOf: [{ enum: [...TIERS, "auto"] }, { pattern: WXH }],
      },
      optimize_prompt_options: {
        type: "object",
        description: "提示词优化配置。",
        properties: {
          mode: { type: "string", enum: ["standard"], default: "standard", description: "5.5 仅支持 standard。" },
        },
      },
      output_format: {
        type: "string",
        enum: ["png", "jpeg"],
        description: "输出格式，5.5 缺省 png。图层拆分时仅控制底图，图层恒为 png。",
      },
      background: {
        type: "string",
        enum: ["auto", "transparent", "opaque"],
        description:
          "透明通道：auto（缺省，模型判断；输出 jpeg 时不带透明）/ transparent（RGBA）/ opaque（RGB）。文生/图生 RGBA 均支持，输入图无需带透明通道（最多 10 张）。图层拆分场景不可传。",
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
    // 条件约束（JSON Schema）。拿不动的（像素总量、宽高比）交给上游。
    allOf: [
      {
        if: { properties: { layer_decomposition: { const: true } }, required: ["layer_decomposition"] },
        then: {
          required: ["image"],
          properties: {
            image: { oneOf: [{ type: "string", minLength: 1 }, { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 1 }] },
            size: { enum: [...TIERS, "auto"] },
            background: false,
          },
        },
        else: {
          required: ["prompt"],
          // 生图场景：档位 1K/1.5K/2K 或 宽x高；auto 只属于图层拆分
          properties: { layer_decomposition_options: false, size: { anyOf: [{ enum: [...TIERS] }, { pattern: WXH }] } },
        },
      },
      {
        // jpeg 不支持透明通道
        not: {
          required: ["output_format", "background"],
          properties: { output_format: { const: "jpeg" }, background: { const: "transparent" } },
        },
      },
    ],
  },

  // ───────────────────────── 响应（官方，非流式） ─────────────────────────
  output: {
    type: "object",
    required: ["data"],
    properties: {
      created: { type: "integer", description: "请求创建时间，Unix 秒。" },
      model: { type: "string", description: "实际使用的模型 ID。" },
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
            size: { type: "string", description: "实际宽高，如 2048x2048。" },
            output_format: { type: ["string", "null"], enum: ["png", "jpeg", null] },
            background: { type: ["string", "null"], enum: ["transparent", "opaque", null], description: "实际透明度类型，可能与请求不同。" },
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
            text_recognition: {
              type: "object",
              description: "规整文字图层的富文本 OCR（需 layer_decomposition_options.text_recognition=true）。",
              properties: {
                text: { type: "string", description: "完整纯文本，行间 \\n。" },
                lines: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      bounding_box: {
                        type: "object",
                        properties: {
                          absolute: { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4 },
                          normalized: { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4 },
                        },
                      },
                      runs: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            text: { type: "string" },
                            style: {
                              type: "object",
                              properties: {
                                similar_font_family: { type: "string", description: "相似字体；无法识别为 unknown。" },
                                foreground_color: { type: "string", description: "#RRGGBB 大写。" },
                                bold: { type: "boolean" },
                                italic: { type: "boolean" },
                                underline: { type: "boolean" },
                                strikethrough: { type: "boolean" },
                                shadow: { type: "boolean" },
                                translucent: { type: "boolean" },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      usage: {
        type: "object",
        description: "用量。计费：仅对成功生成的图片按张计；output_tokens = Σ(宽×高)/256。",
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
    // 生成接口收费，且网关未声明支持幂等键：结果不明时不重发
    idempotent: false,
    // 同步接口；图层拆分最多 99 层，耗时较长
    submitTimeoutMs: 300_000,
    deadlineMs: 330_000,
    // 默认限流 50 IPM；图层拆分会按 max_images 预扣，保守并发
    concurrency: 5,
    // 仅在“确定没发出去”或 429 时重试
    maxSubmitAttempts: 3,
  },
});
