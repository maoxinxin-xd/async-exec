# image.seedream-5-pro.cindy-gateway — Seedream 5.0 pro（经 Cindy LLM 网关，已归档）

> **已归档，不再维护。** 这是早期验证 SDK 时经 Cindy LLM 网关调用 Seedream 5.0 pro 的定义，只是验证过程的产物。
> 直连火山方舟官方接口的现行定义是 [`capabilities/image.seedream-5-pro/`](../../capabilities/image.seedream-5-pro/)。
>
> 保留它的原因：它带有 2026-12-01 真实调用得到的脱敏固件（`fixtures/`），SDK 的回归测试 `test/seedream-gateway.test.ts` 仍以它为样本。
> 下文的“网关实测规则”只对网关成立，**不要**照搬到直连定义（比如直连的图层拆分支持 `size=auto`）。

> 场景、字段、规则、错误目录、验证状态等**由定义生成**的内容见 [CAPABILITY.md](CAPABILITY.md)，不在这里重复。
> 这里只写叙述：背景、怎么复跑、已知的坑。

配置与密钥：`config.BASE_URL`（默认 `https://llm-api.cindy.com.cn`）、`secret.CINDY_LLM_API_KEY`。

- 协议：官方 `POST /api/v3/images/generations`，经 Cindy LLM 网关原生透传前缀访问：
  `{BASE_URL}/volcengine/api/v3/images/generations`，`Authorization: Bearer <KEY>`，同步返回。
- 模型 ID：`bytedance-seed/seedream-5-pro`（上游实际 `doubao-seedream-5-0-pro-260628`）。
- 能力：文生图、单图生图、多图融合（2–10）、图层拆分（底图 + 最多 16 层）、图生透明 RGBA、交互编辑（在图上标注或 prompt 描述位置，无需额外字段）。

### 场景

| 地址 | 做什么 |
|---|---|
| `image.seedream-5-pro.cindy-gateway#generate` | 文生图 / 图生图 / 多图融合 |
| `image.seedream-5-pro.cindy-gateway#layers` | 拆成底图 + 透明图层（最多 16 层） |
| `image.seedream-5-pro.cindy-gateway#rgba` | 图生透明 RGBA |

字段与约束见 [CAPABILITY.md](CAPABILITY.md)。三种用法各是一个场景、各有一份扁平 Schema，没有 `allOf / if / then`（机制见 [docs/SCENARIOS.md](../../docs/SCENARIOS.md)）。

### 策略

`idempotent: false`（收费且网关未声明幂等键）→ 结果不明标 `unknown`、不重发；仅 429 与“确定没发出去”才重试；并发 5；单次超时 180s、总期限 200s。

### 结果

完整响应体：`data[]`（图层拆分时 `data[0]` 为底图 `z_index=0`，其后为图层，含 `name`/`description`/`bounding_box`）与 `usage`。图片 URL **24 小时有效**，需及时转存。

### 验证状态（2026-12-01）

| 项 | 状态 |
|---|---|
| 注册静态检查 | ✅ 无警告 |
| 离线：入参校验矩阵、请求拼装、真实响应固件、错误/重试策略（`test/seedream-gateway.test.ts`，固件在 `fixtures/`）。迁移到场景写法前后，这套断言一条未改（`test/route.ts` 适配） | ✅ |
| 场景写法下三个场景的真实调用（generate / rgba / layers）均复测通过 | ✅ |
| 真实：文生图（1K · png · fast · safety_identifier） | ✅ 约 12–14s |
| 真实：图生图（`input_images=1`） | ✅ 约 60s |
| 真实：图生透明 RGBA（不传 `output_format`） | ✅ 返回 `png/transparent`，约 57–60s |
| 真实：图层拆分（底图 + 3 层，含 `name`/`description`/`bounding_box`） | ✅ 约 35s；另有一次上游报 `image content could not be processed`（偶发，见下） |

复跑：`CINDY_LLM_API_KEY=… npx tsx archive/image.seedream-5-pro.cindy-gateway/live.ts [A B C D]`（会产生费用；`DUMP_DIR=archive/image.seedream-5-pro.cindy-gateway/fixtures` 可重新生成脱敏固件）。

### 网关实测规则

2026-12-01 用不计费的探针逐项确认的网关/上游规则，已经写进定义的 `rules`（带 `enforcedBy`、验证日期与证据），
并生成在 [CAPABILITY.md](CAPABILITY.md#规则)；对应的上游错误翻译在 `errors`（错误目录）。

### 已知行为与坑

- **图层拆分用量不能按尺寸推算**：普通生图/RGBA 符合官方公式 `output_tokens = Σ(宽×高)/256`；图层拆分实测约等于“每张按整张画布计”（两次分别 16344、16366，而按各图尺寸只有约 10942、12050）。对账以 `usage` 为准。
- **图层拆分偶发失败**：同样类型的图，一次成功、一次 `400 the image content could not be processed for layer decomposition`（`accepted=false`，不计费）。SDK 按 `failed/UPSTREAM_REJECTED` 处理，调用方换图或重试。
- **耗时差异大**：文生图 ~13s，图生图/RGBA ~60s，图层拆分 ~35s。
- 图层的 `size` 不等于底图尺寸，坐标以 `bounding_box.absolute`（底图坐标系，像素）为准；`normalized` 在 [0,1000]。

