<!-- 由 async-exec 从 capability.json 生成（npm run capabilities:build），请勿手改 -->

# image.seedream-5-pro.cindy-media

版本 `1` · 状态 `experimental` · 标签 `image` `seedream` `cindy-media`

Seedream 5.0 pro，经 Cindy 插件宿主的媒体直调：文生图、单图生图、多图（2–10）融合。使用当前 Cindy 账号的模型额度；网关、凭证与计费由宿主管理。同步返回，图片 URL 24 小时有效。

## 场景

| 地址 | 说明 | 何时用 | 必填 | 固定值 |
|---|---|---|---|---|
| `image.seedream-5-pro.cindy-media#generate` | 文生图、单图生图、多图（最多 10 张）融合。 | 需要用当前 Cindy 账号额度生成图片时用；不需要自己管网关地址和密钥。图层拆分 / 透明背景在这条通道上不可用。耗时：文生图约 20 秒，带参考图约 1 分钟。 | `prompt` | — |

### generate

文生图、单图生图、多图（最多 10 张）融合。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `prompt` | string | 是 | 提示词（必填）。中文建议 ≤300 字，英文建议 ≤600 词。 |
| `image` | string \| array |  | 参考图：公网可访问的 URL，或 data:image/<格式>;base64,<数据>。最多 10 张；不传即文生图。 |
| `size` | string (pattern) |  | 输出尺寸：档位 1K / 1.5K / 2K（缺省 2K，比例在 prompt 里描述），或 宽x高 像素（总像素 1280x720–约 4.62M、宽高比 1/16–16）。 |
| `output_format` | enum: "png" \| "jpeg" |  | 输出格式，缺省 jpeg。 |
| `response_format` | enum: "url" \| "b64_json" |  | url：24 小时有效的链接（推荐）；b64_json：Base64（体积大）。 |
| `watermark` | boolean |  | 是否加「AI 生成」水印。官方缺省 true，此处缺省 false。 |

检查：

- `pixelArea` `size`：像素 921600–4624220，宽高比 0.0625–16

示例：

```json
{
  "prompt": "一只戴着红色围巾的橘猫坐在雪地里，电影感光线",
  "size": "1K"
}
```

## 规则

| 规则 | 范围 | 谁保证 | 验证 |
|---|---|---|---|
| 宿主不按 Guide 白名单拦截字段：Guide 之外的原生字段（如 layer_decomposition）会被透传到上游。这不是这条通道承诺的行为，所以本能力只收 Guide 列出的字段，其余一律在本地拒绝。 | 全部 | SDK（提交时校验） | 2026-12-02 |
| guidance_scale 虽在 Guide 里，但上游拒绝（not supported by the current model），因此不在场景里。 | 全部 | SDK（提交时校验） | 2026-12-02 |
| 组图（sequential_image_generation*）虽在 Guide 里，但网关拒绝（4000001），因此不在场景里。 | 全部 | SDK（提交时校验） | 2026-12-02 |
| stream、tools、seed 不收：stream 只能是 false，tools 与 seed 在直连同一网关时分别被拒绝 / 静默忽略（2026-12-01），本通道未单独探测。 | 全部 | SDK（提交时校验） | 2026-12-02 |
| model 由能力定义给出、由宿主注入；请求体里不出现 model。网关地址、凭证与计费由宿主管理，所以本能力没有 config 和 secrets。 | 全部 | SDK（提交时校验） | 2026-12-02 |
| size 档位只定总像素，宽高比由模型按 prompt 决定（实测 1K 出 1248x832）。要固定比例请传 宽x高。 | 字段 size | 仅说明 | 2026-12-02 |
| image 最多 10 张；size 不接受 4K / auto 和超出像素上限或宽高比 1/16–16 的 宽x高。 | 字段 image、size | SDK（提交时校验） | 2026-12-02 |
| 只能在 Cindy 插件里运行：插件清单需声明 "cindy": { "models": ["media_request"] } 并经用户安装审批；否则宿主拒绝，任务以 CONFIG 失败。 | 全部 | 网关（可能计费） | 2026-12-02 |

## 错误目录

错误目录只做说明，不改变错误码、状态与重试逻辑。按声明顺序匹配，第一个命中的生效。

| id | 匹配 | 范围 | 建议动作 | 说明 |
|---|---|---|---|---|
| `image-download-failed` | status 400 · contains "Error while downloading" | 全部 | `fix_input` | 上游下载不了这张参考图：请确认 image 是公网可访问的 URL（不是内网/本地地址，也没有过期），或改用 data URL。没有计费。 |
| `gateway-size-not-supported` | status 400 · contains "size is not supported" | 全部 | `fix_input` | 尺寸被网关拦截：只能用 1K / 1.5K / 2K 档位，或总像素在 1280x720 到约 4.62M、宽高比在 1/16–16 之间的 宽x高。 |
| `gateway-too-many-images` | status 400 · contains "at most 10 input images" | 全部 | `fix_input` | 输入图最多 10 张。 |
| `host-quota` | regex /^(QUOTA\|INSUFFICIENT\|BALANCE\|CREDIT)/ | 全部 | `ask_user` 不要重提 | 当前 Cindy 账号的模型额度不足或不可用，请到 Cindy 里查看额度。 |
| `host-auth` | regex /^(AUTH\|LOGIN\|ACCOUNT)/ | 全部 | `ask_user` 不要重提 | Cindy 账号未登录或登录已失效，请在 Cindy 里重新登录后再试。 |
| `rate-limited` | status 429 | 全部 | `wait` | 触发限流。SDK 已退避重试，仍失败请稍后再试。 |
| `outcome-unknown` | status 500/502/503/504 | 全部 |  | 结果不明：上游可能已经接单并计费。不要重新提交；先在 Cindy 里核对用量，再用 resolve() 给这个任务一个结论（成功 / 确认没执行）。 |

## 验证状态

最近验证：**2026-12-02**

在 Cindy 0.1.155 上经插件 async-exec-seedream 真实生成：文生图 1K 约 18 秒；单图生图（公网 URL 参考图）1K 约 59 秒，usage.input_images=1，用量与文生图相同。字段边界经 4 次不计费探针确认。多图融合未在本通道实测。

证据：

- `capabilities/image.seedream-5-pro.cindy-media/fixtures/text2image.json`
- `capabilities/image.seedream-5-pro.cindy-media/fixtures/image2image.json`
- `capabilities/image.seedream-5-pro.cindy-media/fixtures/probes.json`
- `examples/cindy-plugin-seedream/smoke.mjs`
- `test/cindy-media.test.ts`
