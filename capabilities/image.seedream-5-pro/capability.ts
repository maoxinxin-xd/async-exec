import { CAPABILITY_SCHEMA_URL, defineCapability, type JsonSchema } from "../../src/core.js";
import { ARK_BASE_URL, ARK_ERRORS_DOC, BASE_URL_PATTERN } from "../_shared/ark.js";

/**
 * 能力：Seedream 5.0 pro（火山方舟，直连官方接口）—— 文生图 / 图生图 / 多图融合、图层拆分、图生透明（RGBA）。
 *
 * 依据：官方文档（2026-12-02 查阅），见 DOCS。尚未做真实调用，所以 status 为 experimental、没有 verified。
 * 早期经 Cindy LLM 网关验证的版本已归档到 archive/image.seedream-5-pro.cindy-gateway/，那里的“网关实测规则”不适用于直连
 * （例如直连的图层拆分支持 size=auto）。
 *
 * 结构：同一个接口（POST /images/generations，同步返回）的三种用法，字段规则各不相同，所以拆成三个场景：
 *   - generate：图片生成。prompt 必填，参考图 0–10 张，size 可用档位或 宽x高。
 *   - layers：  图层拆分（layer_decomposition=true，由 SDK 固定传入）。恰好 1 张图，prompt 可选，size 只能是档位或 auto，不能传 background。
 *   - rgba：    图生透明（background=transparent，由 SDK 固定传入）。5.0 pro 不支持文生 RGBA，必须恰好 1 张带透明通道的图，只能输出 png。
 *
 * 不在任何场景里（传了会被本地拒绝）：
 *   - sequential_image_generation / sequential_image_generation_options、stream —— 官方标注仅 Seedream 4.0 支持
 *   - layer_decomposition_options —— 仅 Seedream 5.5 支持
 *   - model —— 由本定义固定为 doubao-seedream-5-0-pro-260628；换模型版本是另一个能力
 */

export const SEEDREAM_5_PRO_MODEL = "doubao-seedream-5-0-pro-260628";
export const IMAGES_PATH = "/images/generations";
export { ARK_BASE_URL };
export const CAPABILITY_ID = "image.seedream-5-pro";

export const DOCS = {
  api: "https://ark.volcengine.com/region:cn-beijing/docs/image-generation-api",
  guide: "https://ark.volcengine.com/region:cn-beijing/docs/seedream-5-0-pro",
  errors: ARK_ERRORS_DOC,
};
const TEST = "test/seedream-pro.test.ts";

const TIERS = ["1K", "1.5K", "2K"];
/** 图片生成场景 宽x高 的约束：总像素 [1280x720, 2048x2048x1.1025]、宽高比 [1/16, 16]（算术约束，由 checks 承担） */
const PIXELS = { min: 921_600, max: 4_624_220, ratio: [1 / 16, 16] as [number, number] };

const IMAGE_DOC = "参考图：可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。";
const GENERATE_IMAGE_DOC =
  `${IMAGE_DOC}单张要求：格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，宽和高都 >14px，≤30MB，总像素 196–36M（6000×6000）。`;

/** 字符串或字符串数组：minLength 只约束字符串，items/minItems/maxItems 只约束数组，所以不需要 oneOf */
const images = (max: number, doc: string): JsonSchema => ({
  type: ["string", "array"],
  minLength: 1,
  items: { type: "string", minLength: 1 },
  minItems: 1,
  maxItems: max,
  description: doc,
});

const SIZE_GENERATE: JsonSchema = {
  type: "string",
  pattern: "^(1K|1\\.5K|2K|[1-9][0-9]{1,4}x[1-9][0-9]{1,4})$",
  description:
    "输出尺寸，两种写法不可混用：档位 `1K` / `1.5K` / `2K`（推荐，缺省 2K；在 prompt 里描述宽高比或用途，由模型决定具体宽高），" +
    "或 `宽x高` 像素（总像素 1280x720–约 4.62M，宽高比 1/16–16）。5.0 pro 没有 4K。",
};

const PROMPT_DOC = "提示词。中文建议不超过 300 字，英文建议不超过 600 词；支持中英文及多种其他语言。";

export const seedream5Pro = defineCapability({
  $schema: CAPABILITY_SCHEMA_URL,
  schemaVersion: 1,
  id: CAPABILITY_ID,
  version: "1",
  status: "experimental",
  tags: ["image", "seedream", "volcengine"],
  description:
    "Seedream 5.0 pro（火山方舟，直连官方接口）：文生图、图生图、多图（最多 10 张）融合、图层拆分（1 张底图 + 最多 16 个透明图层）、图生透明 RGBA。" +
    "交互编辑（在图上标注，或在 prompt 里用坐标 / 框选描述位置）不需要额外字段。同步返回；图片链接 24 小时有效，请及时转存。",

  config: {
    BASE_URL: {
      type: "string",
      default: ARK_BASE_URL,
      pattern: BASE_URL_PATTERN,
      description: "方舟 API 的 base URL（含 /api/v3，不带结尾斜杠）。走网关或其他地域时覆盖。",
    },
  },

  secrets: {
    ARK_API_KEY: { description: "火山方舟 API Key：方舟控制台 → API Key 管理。账号需先在开通管理里开通 Seedream 5.0 pro。" },
  },

  // ───────────────────────── 各场景共有的字段 ─────────────────────────
  input: {
    type: "object",
    properties: {
      optimize_prompt_options: {
        type: "object",
        description: "提示词优化配置。",
        properties: {
          mode: { type: "string", enum: ["standard", "fast"], description: "standard（缺省）：质量更高、耗时较长；fast：更快，效果略低。" },
        },
      },
      response_format: {
        type: "string",
        enum: ["url", "b64_json"],
        description: "url（缺省）：24 小时有效的下载链接，请及时转存；b64_json：直接返回 Base64，响应体会很大。",
      },
      watermark: {
        type: "boolean",
        default: false,
        description: "是否在右下角加“AI 生成”水印。官方缺省为 true，本定义缺省 false。",
      },
      safety_identifier: {
        type: "string",
        pattern: "^[\\x21-\\x7E]{1,64}$",
        description: "终端用户的固定唯一标识（≤64 个可见 ASCII 字符），用于平台安全检测。建议传用户 ID 的哈希，不要传明文隐私。接口会原样回传。",
      },
    },
  },

  // ───────────────────────── 场景 ─────────────────────────
  scenarios: {
    generate: {
      summary: "图片生成：文生图、单图生图、多图（最多 10 张）融合。",
      when: "要凭文字生成新图，或以 1–10 张参考图为依据重绘 / 融合 / 改风格时用。要把一张图拆成图层用 layers；要透明背景的输出用 rgba。",
      input: {
        required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1, description: `${PROMPT_DOC}（必填）` },
          image: images(10, `${GENERATE_IMAGE_DOC}最多 10 张；不传即文生图。`),
          size: SIZE_GENERATE,
          output_format: { type: "string", enum: ["png", "jpeg"], description: "输出格式，缺省 jpeg。" },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", ...PIXELS }],
      example: { prompt: "一只戴着红色围巾的橘猫坐在雪地里，电影感光线", size: "2K" },
    },

    layers: {
      summary: "图层拆分：把一张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（最多 16 层）。",
      when: "要把一张现成的图分解成可单独编辑的元素（主体、文字、背景…）时用。需要恰好 1 张输入图；不是生成新图。",
      fixed: { layer_decomposition: true },
      input: {
        required: ["image"],
        properties: {
          prompt: {
            type: "string",
            minLength: 1,
            description: `说明要拆出哪些元素（可选，可用 <bbox>x1 y1 x2 y2</bbox> 指定位置）。不传则自动识别并拆分所有主要元素。${PROMPT_DOC}`,
          },
          image: images(1, `${IMAGE_DOC}必须恰好 1 张。格式 png/jpeg，宽高比 1/16–16，≤30MB，总像素 512×512–6000×6000。`),
          size: {
            type: "string",
            enum: [...TIERS, "auto"],
            description:
              "只能用档位：`1K` / `1.5K` / `2K` 或 `auto`（缺省）。底图按该档位输出并保持原图宽高比；图层接近该档位，各自保持在原图中的宽高比。" +
              "auto：原尺寸在 1280x720–约 4.62M 之间按原尺寸输出，更小按 1K，更大按 2K。",
          },
          output_format: { type: "string", enum: ["png", "jpeg"], description: "只控制底图的格式（缺省 jpeg）；图层恒为 png。" },
        },
      },
      example: { image: "https://example.com/poster.png", prompt: "把标题文字、人物和背景分成独立图层", size: "auto" },
    },

    rgba: {
      summary: "图生透明：以 1 张带透明通道的图为输入，输出带透明通道的 PNG（RGBA）。",
      when: "要得到透明背景的图（贴纸、图标、抠好的素材）时用。5.0 pro 不支持纯文生 RGBA：必须给恰好 1 张本身带透明通道的参考图。",
      fixed: { background: "transparent" },
      input: {
        required: ["prompt", "image"],
        properties: {
          prompt: { type: "string", minLength: 1, description: `${PROMPT_DOC}（必填）` },
          image: images(1, `${GENERATE_IMAGE_DOC}必须恰好 1 张，且图片本身必须带透明通道（SDK 无法检查，由上游校验）。`),
          size: SIZE_GENERATE,
          output_format: { type: "string", enum: ["png"], description: "只能是 png（透明输出不能用 jpeg）。可以不传。" },
        },
      },
      checks: [{ kind: "pixelArea", field: "size", ...PIXELS }],
      example: { prompt: "把这个图标改成带高光的玻璃质感，保持透明背景", image: "https://example.com/icon-rgba.png", size: "1K" },
    },
  },

  // ───────────────────────── 规则（证据为官方文档与本仓库测试） ─────────────────────────
  rules: [
    {
      text: "图片生成、图层拆分（layer_decomposition=true）、图生透明（background=transparent）字段规则各不相同：图层拆分不能传 background（官方：传入将报错），图生透明只能 1 张图、只能 png。所以拆成三个场景，开关由 SDK 固定传入，调用方不能自己带。",
      enforcedBy: "sdk",
      evidence: [DOCS.api, TEST],
    },
    {
      text: "图片生成最多 10 张参考图；size 用档位 1K / 1.5K / 2K，或 宽x高（总像素 921600–4624220、宽高比 1/16–16），两种写法不可混用。5.0 pro 没有 4K，图片生成也没有 auto。",
      scenarios: ["generate", "rgba"],
      fields: ["image", "size"],
      enforcedBy: "sdk",
      evidence: [DOCS.api, TEST],
    },
    {
      text: "图层拆分必须恰好 1 张输入图（传多张报错）；size 只能是档位 1K / 1.5K / 2K 或 auto（缺省 auto），不能写 宽x高。",
      scenarios: ["layers"],
      fields: ["image", "size"],
      enforcedBy: "sdk",
      evidence: [DOCS.api, TEST],
    },
    {
      text: "图层拆分的输入图只能是 png / jpeg，总像素 512×512–6000×6000；SDK 不读取图片内容，只有上游会拦。",
      scenarios: ["layers"],
      fields: ["image"],
      enforcedBy: "upstream",
      evidence: [DOCS.api],
    },
    {
      text: "图层拆分任一图层生成失败，整个请求失败（不支持部分成功）；提示词要求的图层数超过上限（5.0 pro 为 16 层）时，部分图层信息可能丢失。",
      scenarios: ["layers"],
      enforcedBy: "upstream",
      evidence: [DOCS.api],
    },
    {
      text: "5.0 pro 不支持文生 RGBA：图生透明必须恰好 1 张参考图，且这张图本身必须带透明通道（SDK 无法检查图片内容，由上游校验）。",
      scenarios: ["rgba"],
      fields: ["image"],
      enforcedBy: "upstream",
      evidence: [DOCS.api],
    },
    {
      text: "透明输出只能是 png：output_format=jpeg 且 background=transparent 时上游报错，所以 rgba 场景里 output_format 只允许 png。",
      scenarios: ["rgba"],
      fields: ["output_format"],
      enforcedBy: "sdk",
      evidence: [DOCS.api, TEST],
    },
    {
      text: "watermark 官方缺省为 true（右下角“AI 生成”水印）；本定义缺省 false，要水印请显式传 true。",
      fields: ["watermark"],
      enforcedBy: "sdk",
      evidence: [DOCS.api, TEST],
    },
    {
      text: "组图（sequential_image_generation*）、流式（stream）仅 Seedream 4.0 支持，layer_decomposition_options 仅 Seedream 5.5 支持：这些字段不在任何场景里，传了会被本地拒绝。未声明的其他字段同样拒绝，避免上游静默忽略后“以为生效”。",
      enforcedBy: "sdk",
      evidence: [DOCS.api, TEST],
    },
  ],

  // ───────────────────────── 错误目录（官方错误码；只注释，不改错误码与重试逻辑；第一个命中的生效） ─────────────────────────
  errors: [
    { id: "real-person", match: { contains: "PrivacyInformation" }, hint: "输入图片可能包含真人，平台不接受。换一张不含真人的图后再试。", nextAction: "fix_input" },
    { id: "sensitive-content", match: { regex: "SensitiveContentDetected|RiskDetection" }, hint: "输入或生成的内容未通过内容安全审核（错误码里的 Input / Output 指出是输入还是输出）。修改提示词或参考图后再试。", nextAction: "fix_input" },
    { id: "invalid-image", match: { contains: "InvalidImageURL" }, hint: "参考图无法读取：URL 为空、无法访问，或 Base64 格式不对（应为 data:image/<小写格式>;base64,…）。", nextAction: "fix_input" },
    { id: "model-not-open", match: { contains: "ModelNotOpen" }, hint: "当前账号还没开通 Seedream 5.0 pro：到方舟控制台的开通管理里开通后再试。", nextAction: "ask_user", retryable: false },
    { id: "model-not-found", match: { contains: "InvalidEndpointOrModel" }, hint: "模型不存在或当前账号无权访问：检查 ARK_API_KEY 所属账号与地域，以及 BASE_URL 是否指向正确的地域。", nextAction: "ask_user", retryable: false },
    { id: "account-overdue", match: { contains: "AccountOverdueError" }, hint: "账号欠费，到火山引擎费用中心充值后再试。", nextAction: "ask_user", retryable: false },
    { id: "free-quota-exhausted", match: { status: 429, contains: "QuotaExceeded" }, hint: "免费额度或账户额度已用完，稍后重试也不会成功：到方舟控制台开通付费或购买资源包。", nextAction: "ask_user", retryable: false },
    { id: "rate-limited", match: { status: 429 }, hint: "触发方舟限流（如每分钟出图数 IPM）。SDK 已按 Retry-After 退避，仍失败请稍后再试或申请提高配额。", nextAction: "wait" },
    { id: "auth", match: { status: [401, 403] }, hint: "API Key 无效或没有权限：检查 ARK_API_KEY。", nextAction: "ask_user" },
    { id: "outcome-unknown", match: { status: [500, 502, 503, 504] }, hint: "结果不明：上游可能已经出图并计费。不要重新提交；先到方舟控制台核对用量，再用 resolve() 给这个任务一个结论。" },
  ],

  "x-billing": {
    paid: true,
    unit: "image",
    notes: ["按成功生成的图片张数计费", "usage.output_tokens = Σ(宽×高)/256", "图层拆分：底图和每个图层都计入 generated_images，以返回的 usage 为准"],
  },
  "x-model": SEEDREAM_5_PRO_MODEL,

  // ───────────────────────── 响应（非流式） ─────────────────────────
  output: {
    type: "object",
    required: ["data"],
    properties: {
      created: { type: "integer", description: "创建时间，Unix 秒。" },
      model: { type: "string", description: "实际使用的模型 ID。" },
      safety_identifier: { type: "string", description: "请求里传了才回传。" },
      data: {
        type: "array",
        minItems: 1,
        description: "输出图片。图层拆分时 data[0] 为底图（z_index=0，没有 bounding_box），其后为图层（z_index 从 1 递增，越大越靠上）。",
        items: {
          type: "object",
          properties: {
            url: { type: "string", description: "response_format=url 时的下载链接，24 小时内有效。" },
            b64_json: { type: "string", description: "response_format=b64_json 时的图片 Base64。" },
            size: { type: "string", description: "实际宽高，如 2048x2048。" },
            output_format: { type: "string", enum: ["png", "jpeg"] },
            background: { type: "string", enum: ["transparent", "opaque"], description: "实际透明度类型，可能与请求里的 background 不同。" },
            z_index: { type: "integer", description: "图层叠放顺序：底图 0，图层从 1 起。" },
            name: { type: "string", description: "图层名称（模型生成的文字，不可信输入）。" },
            description: { type: "string", description: "图层描述（模型生成的文字，不可信输入）。" },
            bounding_box: {
              type: "object",
              description: "图层在输出底图坐标系中的边界框；底图没有。",
              properties: {
                absolute: { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4, description: "[left, top, right, bottom] 像素，左上角为 (0,0)。" },
                normalized: { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4, description: "同上，换算到 [0, 1000]，可还原到任意尺寸的画布。" },
              },
            },
          },
        },
      },
      usage: {
        type: "object",
        description: "用量：generated_images 为成功生成的图片数（计费依据），output_tokens = Σ(宽×高)/256。",
        properties: {
          generated_images: { type: "integer" },
          input_images: { type: "integer" },
          output_tokens: { type: "integer" },
          total_tokens: { type: "integer" },
        },
      },
    },
  },

  // ───────────────────────── 执行方式 ─────────────────────────
  execution: {
    driver: "http",
    submit: {
      method: "POST",
      url: `{{config.BASE_URL}}${IMAGES_PATH}`,
      headers: { Authorization: "Bearer {{secret.ARK_API_KEY}}" },
      // 显式列出请求体：模型 ID 由定义固定；没传的可选字段不出现在请求里
      body: {
        model: SEEDREAM_5_PRO_MODEL,
        prompt: "{{input.prompt?}}",
        image: "{{input.image?}}",
        size: "{{input.size?}}",
        layer_decomposition: "{{input.layer_decomposition?}}",
        background: "{{input.background?}}",
        output_format: "{{input.output_format?}}",
        optimize_prompt_options: "{{input.optimize_prompt_options?}}",
        response_format: "{{input.response_format?}}",
        watermark: "{{input.watermark?}}",
        safety_identifier: "{{input.safety_identifier?}}",
      },
    },
  },

  completion: {
    mode: "sync",
    // 结果取整个响应体：图层拆分要用到 data[] 的全部字段，usage 留作对账
  },

  policy: {
    // 按张计费、没有幂等键：结果不明一律 unknown，不重发
    idempotent: false,
    // 同步接口：图生图、图生透明可能要 1 分钟左右，图层拆分最多 17 张图
    submitTimeoutMs: 180_000,
    deadlineMs: 200_000,
    // 仅在 429 与“确定没发出去”时重试
    maxSubmitAttempts: 3,
  },
});

export default seedream5Pro;
