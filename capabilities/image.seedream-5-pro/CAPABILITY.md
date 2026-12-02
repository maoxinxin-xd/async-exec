<!-- 由 async-exec build 从能力定义生成，请勿手改；改定义后重新运行 async-exec build -->

# image.seedream-5-pro

版本 `1` · 状态 `experimental` · 标签 `image` `seedream` `volcengine`

Seedream 5.0 pro（火山方舟，直连官方接口）：文生图、图生图、多图（最多 10 张）融合、图层拆分（1 张底图 + 最多 16 个透明图层）、图生透明 RGBA。交互编辑（在图上标注，或在 prompt 里用坐标 / 框选描述位置）不需要额外字段。同步返回；图片链接 24 小时有效，请及时转存。

## 场景

| 地址 | 说明 | 何时用 | 必填 | 固定值 |
|---|---|---|---|---|
| `image.seedream-5-pro#generate` | 图片生成：文生图、单图生图、多图（最多 10 张）融合。 | 要凭文字生成新图，或以 1–10 张参考图为依据重绘 / 融合 / 改风格时用。要把一张图拆成图层用 layers；要透明背景的输出用 rgba。 | `prompt` | — |
| `image.seedream-5-pro#layers` | 图层拆分：把一张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（最多 16 层）。 | 要把一张现成的图分解成可单独编辑的元素（主体、文字、背景…）时用。需要恰好 1 张输入图；不是生成新图。 | `image` | `layer_decomposition: true` |
| `image.seedream-5-pro#rgba` | 图生透明：以 1 张带透明通道的图为输入，输出带透明通道的 PNG（RGBA）。 | 要得到透明背景的图（贴纸、图标、抠好的素材）时用。5.0 pro 不支持纯文生 RGBA：必须给恰好 1 张本身带透明通道的参考图。 | `prompt` `image` | `background: "transparent"` |

### generate

图片生成：文生图、单图生图、多图（最多 10 张）融合。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `optimize_prompt_options` | object |  | 提示词优化配置。 |
| `response_format` | enum: "url" \| "b64_json" |  | url（缺省）：24 小时有效的下载链接，请及时转存；b64_json：直接返回 Base64，响应体会很大。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印。官方缺省为 true，本定义缺省 false。 |
| `safety_identifier` | string (pattern) |  | 终端用户的固定唯一标识（≤64 个可见 ASCII 字符），用于平台安全检测。建议传用户 ID 的哈希，不要传明文隐私。接口会原样回传。 |
| `prompt` | string | 是 | 提示词。中文建议不超过 300 字，英文建议不超过 600 词；支持中英文及多种其他语言。（必填） |
| `image` | string \| array |  | 参考图：可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。单张要求：格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，宽和高都 >14px，≤30MB，总像素 196–36M（6000×6000）。最多 10 张；不传即文生图。 |
| `size` | string (pattern) |  | 输出尺寸，两种写法不可混用：档位 `1K` / `1.5K` / `2K`（推荐，缺省 2K；在 prompt 里描述宽高比或用途，由模型决定具体宽高），或 `宽x高` 像素（总像素 1280x720–约 4.62M，宽高比 1/16–16）。5.0 pro 没有 4K。 |
| `output_format` | enum: "png" \| "jpeg" |  | 输出格式，缺省 jpeg。 |

检查：

- `pixelArea` `size`：像素 921600–4624220，宽高比 0.0625–16

示例：

```json
{
  "prompt": "一只戴着红色围巾的橘猫坐在雪地里，电影感光线",
  "size": "2K"
}
```

### layers

图层拆分：把一张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（最多 16 层）。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `optimize_prompt_options` | object |  | 提示词优化配置。 |
| `response_format` | enum: "url" \| "b64_json" |  | url（缺省）：24 小时有效的下载链接，请及时转存；b64_json：直接返回 Base64，响应体会很大。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印。官方缺省为 true，本定义缺省 false。 |
| `safety_identifier` | string (pattern) |  | 终端用户的固定唯一标识（≤64 个可见 ASCII 字符），用于平台安全检测。建议传用户 ID 的哈希，不要传明文隐私。接口会原样回传。 |
| `prompt` | string |  | 说明要拆出哪些元素（可选，可用 <bbox>x1 y1 x2 y2</bbox> 指定位置）。不传则自动识别并拆分所有主要元素。提示词。中文建议不超过 300 字，英文建议不超过 600 词；支持中英文及多种其他语言。 |
| `image` | string \| array | 是 | 参考图：可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。必须恰好 1 张。格式 png/jpeg，宽高比 1/16–16，≤30MB，总像素 512×512–6000×6000。 |
| `size` | enum: "1K" \| "1.5K" \| "2K" \| "auto" |  | 只能用档位：`1K` / `1.5K` / `2K` 或 `auto`（缺省）。底图按该档位输出并保持原图宽高比；图层接近该档位，各自保持在原图中的宽高比。auto：原尺寸在 1280x720–约 4.62M 之间按原尺寸输出，更小按 1K，更大按 2K。 |
| `output_format` | enum: "png" \| "jpeg" |  | 只控制底图的格式（缺省 jpeg）；图层恒为 png。 |

示例：

```json
{
  "image": "https://example.com/poster.png",
  "prompt": "把标题文字、人物和背景分成独立图层",
  "size": "auto"
}
```

### rgba

图生透明：以 1 张带透明通道的图为输入，输出带透明通道的 PNG（RGBA）。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `optimize_prompt_options` | object |  | 提示词优化配置。 |
| `response_format` | enum: "url" \| "b64_json" |  | url（缺省）：24 小时有效的下载链接，请及时转存；b64_json：直接返回 Base64，响应体会很大。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印。官方缺省为 true，本定义缺省 false。 |
| `safety_identifier` | string (pattern) |  | 终端用户的固定唯一标识（≤64 个可见 ASCII 字符），用于平台安全检测。建议传用户 ID 的哈希，不要传明文隐私。接口会原样回传。 |
| `prompt` | string | 是 | 提示词。中文建议不超过 300 字，英文建议不超过 600 词；支持中英文及多种其他语言。（必填） |
| `image` | string \| array | 是 | 参考图：可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。单张要求：格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，宽和高都 >14px，≤30MB，总像素 196–36M（6000×6000）。必须恰好 1 张，且图片本身必须带透明通道（SDK 无法检查，由上游校验）。 |
| `size` | string (pattern) |  | 输出尺寸，两种写法不可混用：档位 `1K` / `1.5K` / `2K`（推荐，缺省 2K；在 prompt 里描述宽高比或用途，由模型决定具体宽高），或 `宽x高` 像素（总像素 1280x720–约 4.62M，宽高比 1/16–16）。5.0 pro 没有 4K。 |
| `output_format` | enum: "png" |  | 只能是 png（透明输出不能用 jpeg）。可以不传。 |

检查：

- `pixelArea` `size`：像素 921600–4624220，宽高比 0.0625–16

示例：

```json
{
  "prompt": "把这个图标改成带高光的玻璃质感，保持透明背景",
  "image": "https://example.com/icon-rgba.png",
  "size": "1K"
}
```

## 密钥

值永远不在定义里，只在发请求时从 SecretProvider 取。

| 名称 | 必填 | 说明 |
|---|---|---|
| `ARK_API_KEY` | 是 | 火山方舟 API Key：方舟控制台 → API Key 管理。账号需先在开通管理里开通 Seedream 5.0 pro。 |

## 部署配置

| 名称 | 类型 | 缺省 | 说明 |
|---|---|---|---|
| `BASE_URL` | string | `https://ark.cn-beijing.volces.com/api/v3` | 方舟 API 的 base URL（含 /api/v3，不带结尾斜杠）。走网关或其他地域时覆盖。 |

## 规则

| 规则 | 范围 | 谁保证 | 验证 |
|---|---|---|---|
| 图片生成、图层拆分（layer_decomposition=true）、图生透明（background=transparent）字段规则各不相同：图层拆分不能传 background（官方：传入将报错），图生透明只能 1 张图、只能 png。所以拆成三个场景，开关由 SDK 固定传入，调用方不能自己带。 | 全部 | SDK（提交时校验） |  |
| 图片生成最多 10 张参考图；size 用档位 1K / 1.5K / 2K，或 宽x高（总像素 921600–4624220、宽高比 1/16–16），两种写法不可混用。5.0 pro 没有 4K，图片生成也没有 auto。 | 场景 generate、rgba；字段 image、size | SDK（提交时校验） |  |
| 图层拆分必须恰好 1 张输入图（传多张报错）；size 只能是档位 1K / 1.5K / 2K 或 auto（缺省 auto），不能写 宽x高。 | 场景 layers；字段 image、size | SDK（提交时校验） |  |
| 图层拆分的输入图只能是 png / jpeg，总像素 512×512–6000×6000；SDK 不读取图片内容，只有上游会拦。 | 场景 layers；字段 image | 上游（可能计费） |  |
| 图层拆分任一图层生成失败，整个请求失败（不支持部分成功）；提示词要求的图层数超过上限（5.0 pro 为 16 层）时，部分图层信息可能丢失。 | 场景 layers | 上游（可能计费） |  |
| 5.0 pro 不支持文生 RGBA：图生透明必须恰好 1 张参考图，且这张图本身必须带透明通道（SDK 无法检查图片内容，由上游校验）。 | 场景 rgba；字段 image | 上游（可能计费） |  |
| 透明输出只能是 png：output_format=jpeg 且 background=transparent 时上游报错，所以 rgba 场景里 output_format 只允许 png。 | 场景 rgba；字段 output_format | SDK（提交时校验） |  |
| watermark 官方缺省为 true（右下角“AI 生成”水印）；本定义缺省 false，要水印请显式传 true。 | 字段 watermark | SDK（提交时校验） |  |
| 组图（sequential_image_generation*）、流式（stream）仅 Seedream 4.0 支持，layer_decomposition_options 仅 Seedream 5.5 支持：这些字段不在任何场景里，传了会被本地拒绝。未声明的其他字段同样拒绝，避免上游静默忽略后“以为生效”。 | 全部 | SDK（提交时校验） |  |

## 错误目录

错误目录只做说明，不改变错误码、状态与重试逻辑。按声明顺序匹配，第一个命中的生效。

| id | 匹配 | 范围 | 建议动作 | 说明 |
|---|---|---|---|---|
| `real-person` | contains "PrivacyInformation" | 全部 | `fix_input` | 输入图片可能包含真人，平台不接受。换一张不含真人的图后再试。 |
| `sensitive-content` | regex /SensitiveContentDetected\|RiskDetection/ | 全部 | `fix_input` | 输入或生成的内容未通过内容安全审核（错误码里的 Input / Output 指出是输入还是输出）。修改提示词或参考图后再试。 |
| `invalid-image` | contains "InvalidImageURL" | 全部 | `fix_input` | 参考图无法读取：URL 为空、无法访问，或 Base64 格式不对（应为 data:image/<小写格式>;base64,…）。 |
| `model-not-open` | contains "ModelNotOpen" | 全部 | `ask_user` 不要重提 | 当前账号还没开通 Seedream 5.0 pro：到方舟控制台的开通管理里开通后再试。 |
| `model-not-found` | contains "InvalidEndpointOrModel" | 全部 | `ask_user` 不要重提 | 模型不存在或当前账号无权访问：检查 ARK_API_KEY 所属账号与地域，以及 BASE_URL 是否指向正确的地域。 |
| `account-overdue` | contains "AccountOverdueError" | 全部 | `ask_user` 不要重提 | 账号欠费，到火山引擎费用中心充值后再试。 |
| `free-quota-exhausted` | status 429 · contains "QuotaExceeded" | 全部 | `ask_user` 不要重提 | 免费额度或账户额度已用完，稍后重试也不会成功：到方舟控制台开通付费或购买资源包。 |
| `rate-limited` | status 429 | 全部 | `wait` | 触发方舟限流（如每分钟出图数 IPM）。SDK 已按 Retry-After 退避，仍失败请稍后再试或申请提高配额。 |
| `auth` | status 401/403 | 全部 | `ask_user` | API Key 无效或没有权限：检查 ARK_API_KEY。 |
| `outcome-unknown` | status 500/502/503/504 | 全部 |  | 结果不明：上游可能已经出图并计费。不要重新提交；先到方舟控制台核对用量，再用 resolve() 给这个任务一个结论。 |

## 自定义字段（`x-`）

由开发者自行定义，SDK 原样保留、不解释。

- `x-billing`：`{"paid":true,"unit":"image","notes":["按成功生成的图片张数计费","usage.output_tokens = Σ(宽×高)/256","图层拆分：底图和每个图层都计入 generated_images，以返回的 usage 为准"]}`
- `x-model`：`"doubao-seedream-5-0-pro-260628"`
