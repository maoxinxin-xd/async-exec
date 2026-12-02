<!-- 由 async-exec build 从能力定义生成，请勿手改；改定义后重新运行 async-exec build -->

# image.seedream-5-pro.cindy-gateway

版本 `3` · 状态 `deprecated` · 标签 `image` `seedream` `volcengine`

【已归档：经 Cindy LLM 网关的验证版，现行直连定义见 image.seedream-5-pro】Seedream 5.0 pro：文生图、单图生图、多图（2–10）融合、图层拆分（底图 + 最多 16 层）、图生透明 RGBA。交互编辑（用坐标/框选/箭头指定编辑位置）通过在输入图上标注或在 prompt 里描述实现，不需要额外字段。同步返回，图片 URL 24 小时有效。

## 场景

| 地址 | 说明 | 何时用 | 必填 | 固定值 |
|---|---|---|---|---|
| `image.seedream-5-pro.cindy-gateway#generate` | 文生图、单图生图、多图（最多 10 张）融合。 | 要凭文字生成新图，或以 1–10 张参考图为依据重绘/融合/改风格时用。要拆图层用 layers；要透明背景的输出用 rgba。 | `prompt` | — |
| `image.seedream-5-pro.cindy-gateway#layers` | 把一张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（pro 最多 16 层）。 | 要把一张现成的图分解成可单独编辑的元素（主体、文字、背景…）时用。需要恰好 1 张输入图；不是生成新图。 | `image` | `layer_decomposition: true` |
| `image.seedream-5-pro.cindy-gateway#rgba` | 图生透明：以 1 张带透明通道的图为输入，输出带透明通道（RGBA）的 PNG。 | 要得到带透明背景的图（贴纸、图标、抠好的素材）时用。pro 不支持纯文生 RGBA，必须给 1 张带透明通道的输入图。 | `prompt` `image` | `background: "transparent"` |

### generate

文生图、单图生图、多图（最多 10 张）融合。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `model` | enum: "bytedance-seed/seedream-5-pro" |  | 模型 ID（网关侧 ID）。上游实际模型：doubao-seedream-5-0-pro-260628。 |
| `optimize_prompt_options` | object |  | 提示词优化配置。 |
| `output_format` | enum: "png" \| "jpeg" |  | 输出格式，pro 缺省 jpeg。图层拆分时仅控制底图，图层恒为 png。 |
| `response_format` | enum: "url" \| "b64_json" |  | url：24 小时有效的下载链接，请及时转存；b64_json：Base64（体积大）。 |
| `watermark` | boolean |  | 是否在右下角加「AI 生成」水印。官方缺省为 true，此处缺省 false。 |
| `safety_identifier` | string (pattern) |  | 终端用户唯一标识（≤64 位可见 ASCII），建议传用户 ID/邮箱的哈希，勿传明文隐私。接口会原样回传。 |
| `prompt` | string | 是 | 提示词（必填）。中文建议 ≤300 字，英文建议 ≤600 词；支持中英及多语种。 |
| `image` | string \| array |  | 参考图：公网可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，单边>14px，≤30MB，总像素 196–36M。 最多 10 张；不传即文生图。 |
| `size` | string (pattern) |  | 输出尺寸：档位 `1K`/`1.5K`/`2K`（推荐，并在 prompt 里描述比例；缺省 2K），或 `宽x高` 像素（总像素 1280x720–约 4.62M、宽高比 1/16–16，两种写法不可混用）。网关不接受 `4K`、`auto`。 |
| `background` | enum: "opaque" |  | 不透明（缺省即如此），无需传。要透明输出请用 rgba 场景。 |

检查：

- `pixelArea` `size`：像素 921600–4624220，宽高比 0.0625–16

示例：

```json
{
  "prompt": "一只戴着红色围巾的橘猫坐在雪地里，电影感光线",
  "size": "1K"
}
```

### layers

把一张图拆成 1 张底图 + 多个带透明通道的 PNG 图层（pro 最多 16 层）。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `model` | enum: "bytedance-seed/seedream-5-pro" |  | 模型 ID（网关侧 ID）。上游实际模型：doubao-seedream-5-0-pro-260628。 |
| `optimize_prompt_options` | object |  | 提示词优化配置。 |
| `output_format` | enum: "png" \| "jpeg" |  | 输出格式，pro 缺省 jpeg。图层拆分时仅控制底图，图层恒为 png。 |
| `response_format` | enum: "url" \| "b64_json" |  | url：24 小时有效的下载链接，请及时转存；b64_json：Base64（体积大）。 |
| `watermark` | boolean |  | 是否在右下角加「AI 生成」水印。官方缺省为 true，此处缺省 false。 |
| `safety_identifier` | string (pattern) |  | 终端用户唯一标识（≤64 位可见 ASCII），建议传用户 ID/邮箱的哈希，勿传明文隐私。接口会原样回传。 |
| `prompt` | string |  | 说明想怎么拆（可选）。不传则自动识别并拆分主要元素。 |
| `image` | string \| array | 是 | 参考图：公网可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，单边>14px，≤30MB，总像素 196–36M。 必须恰好 1 张；图层拆分要求 png/jpeg，总像素 512×512–6000×6000。 |
| `size` | enum: "1K" \| "1.5K" \| "2K" |  | 只能用档位 `1K`/`1.5K`/`2K`；不传则按输入图尺寸输出。网关不接受 `auto` 和 `宽x高`。 |

示例：

```json
{
  "image": "https://example.com/input.png",
  "size": "1K",
  "prompt": "把主体、文字和背景分成独立图层"
}
```

### rgba

图生透明：以 1 张带透明通道的图为输入，输出带透明通道（RGBA）的 PNG。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `model` | enum: "bytedance-seed/seedream-5-pro" |  | 模型 ID（网关侧 ID）。上游实际模型：doubao-seedream-5-0-pro-260628。 |
| `optimize_prompt_options` | object |  | 提示词优化配置。 |
| `output_format` | enum: "png" |  | 只能是 png（透明通道需要）；不传则上游自动使用 png。 |
| `response_format` | enum: "url" \| "b64_json" |  | url：24 小时有效的下载链接，请及时转存；b64_json：Base64（体积大）。 |
| `watermark` | boolean |  | 是否在右下角加「AI 生成」水印。官方缺省为 true，此处缺省 false。 |
| `safety_identifier` | string (pattern) |  | 终端用户唯一标识（≤64 位可见 ASCII），建议传用户 ID/邮箱的哈希，勿传明文隐私。接口会原样回传。 |
| `prompt` | string | 是 | 提示词（必填）。 |
| `image` | string \| array | 是 | 参考图：公网可访问的 URL，或 `data:image/<小写格式>;base64,<data>`。格式 jpeg/png/webp/bmp/tiff/gif/heic/heif，宽高比 1/16–16，单边>14px，≤30MB，总像素 196–36M。 必须恰好 1 张，且必须带透明通道（SDK 无法检查，由上游校验）。 |
| `size` | string (pattern) |  | 输出尺寸：档位 `1K`/`1.5K`/`2K`（推荐，并在 prompt 里描述比例；缺省 2K），或 `宽x高` 像素（总像素 1280x720–约 4.62M、宽高比 1/16–16，两种写法不可混用）。网关不接受 `4K`、`auto`。 |

检查：

- `pixelArea` `size`：像素 921600–4624220，宽高比 0.0625–16

示例：

```json
{
  "prompt": "把这个红色圆形变成带高光的红色玻璃球，保持透明背景",
  "image": "https://example.com/rgba-input.png",
  "size": "1K"
}
```

## 密钥

值永远不在定义里，只在发请求时从 SecretProvider 取。

| 名称 | 必填 | 说明 |
|---|---|---|
| `CINDY_LLM_API_KEY` | 是 | Cindy LLM 网关的 API Key（在网关里申请）。 |

## 部署配置

| 名称 | 类型 | 缺省 | 说明 |
|---|---|---|---|
| `BASE_URL` | string | `https://llm-api.cindy.com.cn` | 网关根地址，如 https://llm-api.cindy.com.cn；不要带结尾斜杠或查询串。 |

## 规则

| 规则 | 范围 | 谁保证 | 验证 |
|---|---|---|---|
| 组图（sequential_image_generation*）、流式（stream）、tools 不可用：网关直接拦截（4000001）。这些字段不在任何场景里，传了会被本地拒绝。 | 全部 | SDK（提交时校验） | 2026-12-01 |
| guidance_scale 不被当前模型支持，layer_decomposition_options 仅 5.5 支持：这两个字段不在任何场景里。 | 全部 | SDK（提交时校验） | 2026-12-01 |
| 未知字段（如 seed）会被上游静默忽略而不是报错，所以本地一律拒绝，避免“以为生效”。 | 全部 | SDK（提交时校验） | 2026-12-01 |
| 图层拆分必须恰好 1 张输入图（上游：requires exactly one input image）。 | 场景 layers；字段 image | SDK（提交时校验） | 2026-12-01 |
| 图层拆分的 size 只能用档位 1K / 1.5K / 2K：网关不接受 auto，上游不接受显式宽x高；不传则按输入图尺寸输出。 | 场景 layers；字段 size | SDK（提交时校验） | 2026-12-01 |
| size 不接受 4K、auto，也不接受超出像素上限（约 4.62M）或宽高比超出 1/16–16 的 宽x高；这类请求在本地被拦下，不会发出。 | 场景 generate、rgba；字段 size | SDK（提交时校验） | 2026-12-01 |
| image 最多 10 张（网关：image supports at most 10 input images）。 | 场景 generate；字段 image | SDK（提交时校验） | 2026-12-01 |
| generate 场景里 background 只能是 opaque（缺省即如此）；要透明输出请用 rgba 场景。 | 场景 generate；字段 background | SDK（提交时校验） | 2026-12-01 |
| 图生透明必须恰好 1 张输入图，pro 不支持纯文生 RGBA（上游：transparent background requires exactly one input image）。 | 场景 rgba；字段 image | SDK（提交时校验） | 2026-12-01 |
| 图生透明的输入图必须带透明通道；SDK 无法检查图片内容，只有上游会判断。 | 场景 rgba；字段 image | 上游（可能计费） | 2026-12-01 |
| 图生透明时 output_format 只能是 png（jpeg 会被上游拒绝）；不传则上游自动使用 png。 | 场景 rgba；字段 output_format | SDK（提交时校验） | 2026-12-01 |
| 图层拆分的用量（usage）不能按各图尺寸推算：实测约等于“每张按整张画布计”，对账以返回的 usage 为准。 | 场景 layers | 仅说明 | 2026-12-01 |
| 图层拆分偶发失败：同一类图可能一次成功、一次 400（image content could not be processed）。未计费，换图或稍后重试即可。 | 场景 layers | 仅说明 | 2026-12-01 |

## 错误目录

错误目录只做说明，不改变错误码、状态与重试逻辑。按声明顺序匹配，第一个命中的生效。

| id | 匹配 | 范围 | 建议动作 | 说明 |
|---|---|---|---|---|
| `layers-image-not-processable` | status 400 · contains "could not be processed for layer decomposition" | layers | `retry` 可重提 | 上游偶发无法处理这张图，没有计费。换一张图，或稍后用同一张图再试一次。 |
| `image-download-failed` | status 400 · contains "Error while downloading" | 全部 | `fix_input` | 上游下载不了这张参考图：请确认 image 是公网可访问的 URL（不是内网/本地地址，也没有过期）；或改用 data URL。没有计费。 |
| `gateway-size-not-supported` | status 400 · contains "size is not supported" | 全部 | `fix_input` | 尺寸被网关拦截：只能用 1K / 1.5K / 2K 档位，或总像素在 1280x720 到约 4.62M、宽高比在 1/16–16 之间的 宽x高；不支持 4K 和 auto。 |
| `gateway-too-many-images` | status 400 · contains "at most 10 input images" | 全部 | `fix_input` | 输入图最多 10 张。 |
| `needs-exactly-one-image` | status 400 · contains "exactly one input image" | 全部 | `fix_input` | 图层拆分和图生透明都必须恰好 1 张输入图。 |
| `transparent-needs-png` | status 400 · contains "must be png when background is transparent" | 全部 | `fix_input` | 透明输出只能是 png，请去掉 output_format 或设为 png。 |
| `native-route-not-enabled` | status 400 · contains "model-bound resource" | 全部 | `ask_user` 不要重提 | 网关尚未为这把密钥/这个模型开通原生通道，请联系网关管理员。不要重试。 |
| `auth` | status 401/403 | 全部 | `ask_user` | 密钥无效或没有权限，请检查 CINDY_LLM_API_KEY。 |
| `rate-limited` | status 429 | 全部 | `wait` | 触发限流（默认 50 IPM）。SDK 已按 Retry-After 退避重试，仍失败请稍后再试。 |
| `outcome-unknown-5xx` | status 500/502/503/504 | 全部 |  | 结果不明：上游可能已经接单并计费。不要重新提交；请先到上游核对用量，再用 SDK 的 resolve() 给这个任务一个结论（成功 / 确认没执行）。 |

## 验证状态

最近验证：**2026-12-01**

generate / rgba / layers 三个场景均用真实原生调用验证通过；规则逐条经不计费的探针请求确认。

证据：

- `archive/image.seedream-5-pro.cindy-gateway/fixtures/text2image.json`
- `archive/image.seedream-5-pro.cindy-gateway/fixtures/rgba.json`
- `archive/image.seedream-5-pro.cindy-gateway/fixtures/layers.json`
- `archive/image.seedream-5-pro.cindy-gateway/live.ts`
- `test/seedream-gateway.test.ts`

## 自定义字段（`x-`）

由开发者自行定义，SDK 原样保留、不解释。

- `x-billing`：`{"paid":true,"unit":"image","notes":["普通生图/RGBA：output_tokens = Σ(宽×高)/256","图层拆分：以返回的 usage 为准，最多 1 张底图 + 16 层"]}`
