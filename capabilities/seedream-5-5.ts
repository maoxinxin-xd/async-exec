import { defineCapability } from "../src/index.js";

/**
 * 能力：Seedream 5.5 —— 文生图 / 图生图 / 多图融合、图层拆分（含富文本 OCR）、原生 RGBA（含文生 RGBA）。
 *
 * 状态：搁置。网关的原生透传通道尚未登记 bytedance-seed/seedream-5-5（见 capabilities/README.md）。
 * 协议：火山方舟原生 Images API，经 Cindy LLM 网关原生透传前缀 /volcengine 访问。依据：官方 5.5 接口文档（2026-11）。
 *
 * 结构：三个场景，各自一份扁平的入参 Schema（没有 allOf / if / then），调用地址 `image.seedream-5-5#generate` / `#layers` / `#rgba`。
 * 5.5 不支持：组图 sequential_image_generation*、流式 stream、tools —— 这些字段不在任何场景里，传了会被严格拒绝。
 * 密钥：Authorization 使用 {{secret.CINDY_LLM_API_KEY}}，由 SecretProvider 提供，不落库。
 * 配置：base URL 通过 {{config.BASE_URL}} 注入，缺省为 Cindy LLM 网关。
 */

export const SEEDREAM_5_5_MODEL = "bytedance-seed/seedream-5-5";
export const DEFAULT_BASE_URL = "https://llm-api.cindy.com.cn";
export const IMAGES_PATH = "/volcengine/api/v3/images/generations";
/** 默认配置下的完整请求地址 */
export const GATEWAY_URL = `${DEFAULT_BASE_URL}${IMAGES_PATH}`;
export const CAPABILITY_ID = "image.seedream-5-5";

const TIERS = ["1K", "1.5K", "2K"];

/** 5.5 总像素 [1280x720, 2880x2880]、宽高比 [1/16, 16] */
const PIXELS = { min: 921_600, max: 8_294_400, ratio: [1 / 16, 16] as [number, number] };

const IMAGE_DOC =
  "参考图：公网可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，单边>14px，≤30MB，总像素 196–36M。";

/** 字符串或字符串数组：minLength 只约束字符串，items/minItems/maxItems 只约束数组，所以不需要 oneOf */
const images = (min: number, max: number, doc: string) => ({
  type: ["string", "array"],
  minLength: 1,
  items: { type: "string", minLength: 1 },
  minItems: min,
  maxItems: max,
  description: doc,
});

const SIZE_FREE = {
  type: "string",
  pattern: "^(1K|1\\.5K|2K|[1-9][0-9]{2,4}x[1-9][0-9]{2,4})$",
  description:
    "输出尺寸：档位 `1K`/`1.5K`/`2K`（推荐，并在 prompt 里描述比例；缺省 2K），或 `宽x高` 像素（总像素 1280x720–2880x2880、宽高比 1/16–16，两种写法不可混用）。`auto` 只属于图层拆分。",
};

export const seedream55 = defineCapability({
  id: CAPABILITY_ID,
  version: "2",
  description:
    "Seedream 5.5：文生图、单图生图、多图（2–10）融合、图层拆分（底图 + 最多 99 层，可选富文本 OCR）、原生 RGBA 透明图（含文生 RGBA）。同步返回，24 小时有效的图片 URL。",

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

  // ───────────────────────── 共享入参 ─────────────────────────
  input: {
    type: "object",
    description: "官方请求体中各场景共有的字段。未声明的字段一律拒绝。",
    properties: {
      model: { type: "string", enum: [SEEDREAM_5_5_MODEL], default: SEEDREAM_5_5_MODEL, description: "模型 ID（网关侧 ID）。" },
      optimize_prompt_options: {
        type: "object",
        description: "提示词优化配置。",
        properties: { mode: { type: "string", enum: ["standard"], default: "standard", description: "5.5 仅支持 standard。" } },
      },
      output_format: { type: "string", enum: ["png", "jpeg"], description: "输出格式，5.5 缺省 png。图层拆分时仅控制底图，图层恒为 png。" },
      response_format: {
        type: "string",
        enum: ["url", "b64_json"],
        default: "url",
        description: "url：24 小时有效的下载链接，请及时转存；b64_json：Base64（体积大）。",
      },
      watermark: { type: "boolean", default: false, description: "是否在右下角加「AI 生成」水印。官方缺省为 true，此处缺省 false。" },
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
          prompt: { type: "string", minLength: 1, description: "提示词（必填）。中文建议 ≤300 字，英文建议 ≤600 词；支持中英及多语种。" },
          image: images(1, 10, `${IMAGE_DOC} 最多 10 张；不传即文生图。`),
          size: SIZE_FREE,
          background: { type: "string", enum: ["auto", "opaque"], description: "auto（缺省，模型判断；输出 jpeg 时不带透明）/ opaque（RGB）。要透明输出请用 rgba 场景。" },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", ...PIXELS }],
      example: { prompt: "a red apple on a white table", size: "1K" },
    },

    layers: {
      summary: "把一张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（5.5 最多 99 层），可选富文本 OCR。",
      when: "要把一张现成的图分解成可单独编辑的元素（主体、文字、背景…），或要识别并返回规整文字的内容与样式时用。需要恰好 1 张输入图；不是生成新图。",
      fixed: { layer_decomposition: true },
      input: {
        required: ["image"],
        properties: {
          prompt: { type: "string", minLength: 1, description: "说明想怎么拆（可选）。不传则自动识别并拆分所有主要元素。" },
          image: images(1, 1, `${IMAGE_DOC} 必须恰好 1 张；图层拆分要求 png/jpeg，总像素 512×512–6000×6000。`),
          size: {
            type: "string",
            enum: [...TIERS, "auto"],
            description: "档位 `1K`/`1.5K`/`2K`，或 `auto`（缺省，按输入图尺寸与宽高比输出）。不接受 `宽x高`。",
          },
          layer_decomposition_options: {
            type: "object",
            description: "图层拆分配置。",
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
        },
      },
      example: { image: "https://example.com/poster.png", size: "1K", layer_decomposition_options: { max_images: 8, text_recognition: true } },
    },

    rgba: {
      summary: "输出带透明通道（RGBA）的 PNG：文生 RGBA，或以最多 10 张参考图生成（参考图无需带透明通道）。",
      when: "要得到带透明背景的图（贴纸、图标、抠好的素材）时用。",
      fixed: { background: "transparent" },
      input: {
        required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1, description: "提示词（必填）。" },
          image: images(1, 10, `${IMAGE_DOC} 最多 10 张；不传即文生 RGBA；输入图无需带透明通道。`),
          size: SIZE_FREE,
          output_format: { type: "string", enum: ["png"], description: "只能是 png（透明通道需要）。" },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", ...PIXELS }],
      example: { prompt: "a single yellow star sticker", size: "1K", output_format: "png" },
    },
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
            text_recognition: {
              type: "object",
              description: "规整文字图层的富文本 OCR（需 layer_decomposition_options.text_recognition=true）。内容来自图片，视为不可信文本。",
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
    // 同步接口；图层拆分最多 99 层，耗时较长
    submitTimeoutMs: 300_000,
    deadlineMs: 330_000,
    // 默认限流 50 IPM；图层拆分会按 max_images 预扣，保守并发
    concurrency: 5,
    // 仅在“确定没发出去”或 429 时重试
    maxSubmitAttempts: 3,
  },
});
