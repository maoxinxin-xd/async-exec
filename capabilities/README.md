# capabilities/

能力 Schema（`defineCapability`）。每个文件一个能力，由 `executor.register()` 在注册时做静态检查（语法、引用、路径、配置）。

| 文件 | 能力 | 状态 |
|---|---|---|
| `seedream-5-pro.ts` | `image.seedream-5-pro` | ✅ 已用真实调用验证 |
| `seedream-5-5.ts` | `image.seedream-5-5`（同样三个场景） | ⏸ 搁置：网关原生通道尚未登记该模型 |

两个能力共用同一套配置与密钥：`config.BASE_URL`（默认 `https://llm-api.cindy.com.cn`）、`secret.CINDY_LLM_API_KEY`。

---

## seedream-5-pro.ts — Seedream 5.0 pro（火山方舟原生协议）

- 协议：官方 `POST /api/v3/images/generations`，经 Cindy LLM 网关原生透传前缀访问：
  `{BASE_URL}/volcengine/api/v3/images/generations`，`Authorization: Bearer <KEY>`，同步返回。
- 模型 ID：`bytedance-seed/seedream-5-pro`（上游实际 `doubao-seedream-5-0-pro-260628`）。
- 能力：文生图、单图生图、多图融合（2–10）、图层拆分（底图 + 最多 16 层）、图生透明 RGBA、交互编辑（在图上标注或 prompt 描述位置，无需额外字段）。

### 场景与入参

入参即官方请求体，**未声明的字段一律拒绝**（上游会静默忽略未知字段，让它们混进去只会制造“以为生效”的错觉）。
三种用法各是一个**场景**，各自一份扁平 Schema，**没有 `allOf / if / then`**（机制见 [docs/SCENARIOS.md](../docs/SCENARIOS.md)）。调用地址：

| 场景 | 地址 | 做什么 | 必填 | `fixed`（SDK 自动带） |
|---|---|---|---|---|
| `generate` | `image.seedream-5-pro#generate` | 文生图 / 图生图 / 多图融合 | `prompt` | — |
| `layers` | `image.seedream-5-pro#layers` | 拆成底图 + 透明图层（最多 16 层） | `image`（恰好 1 张） | `layer_decomposition: true` |
| `rgba` | `image.seedream-5-pro#rgba` | 图生透明 RGBA | `prompt` + `image`（恰好 1 张，须带透明通道） | `background: "transparent"` |

| 字段 | 所在场景 | 说明 |
|---|---|---|
| `prompt` | generate、rgba 必填；layers 可选 | |
| `image` | 全部 | URL 或 data URL；generate 1–10 张，layers/rgba 恰好 1 张（字符串或单元素数组） |
| `size` | 全部 | generate/rgba：档位 `1K`/`1.5K`/`2K` 或 `宽x高`；layers：只能档位 |
| `background` | 仅 generate | 只能 `opaque`（缺省即如此）；要透明用 rgba |
| `output_format` | 共享；rgba 里只能 `png` | `png` / `jpeg`（pro 缺省 jpeg）；layers 时仅作用于底图 |
| `optimize_prompt_options.mode` | 共享 | `standard`（缺省）/ `fast` |
| `response_format` | 共享 | `url`（缺省，24h 签名链接）/ `b64_json` |
| `watermark` | 共享 | 缺省 **false**（官方缺省 true） |
| `safety_identifier` | 共享 | ≤64 位可见 ASCII，原样回传 |

结构表达的规则（无需任何条件关键字）：layers 里没有 `background` 字段（所以不可传）、`size` 是枚举（所以不能写 `宽x高`/`auto`）、`image` 恰好 1 张；
rgba 里 `output_format` 只剩 `png`。算术约束用内置检查：generate / rgba 的 `size` 为 `宽x高` 时检查总像素 1280x720–约 4.62M 与宽高比 1/16–16
（超出会在**本地**被拦下，不再发请求）。输入图是否带透明通道只有上游能判断，交给上游（400，不计费）。

不在入参里：组图 `sequential_image_generation*`、流式 `stream`、`tools`、`guidance_scale`、`layer_decomposition_options`（仅 5.5）、`seed`（官方未列）。

### 策略

`idempotent: false`（收费且网关未声明幂等键）→ 结果不明标 `unknown`、不重发；仅 429 与“确定没发出去”才重试；并发 5；单次超时 180s、总期限 200s。

### 结果

完整响应体：`data[]`（图层拆分时 `data[0]` 为底图 `z_index=0`，其后为图层，含 `name`/`description`/`bounding_box`）与 `usage`。图片 URL **24 小时有效**，需及时转存。

### 验证状态（2026-12-01）

| 项 | 状态 |
|---|---|
| 注册静态检查 | ✅ 无警告 |
| 离线：入参校验矩阵、请求拼装、真实响应固件、错误/重试策略（`test/seedream-pro.test.ts`，固件在 `test/fixtures/seedream-5-pro/`）。迁移到场景写法前后，这套断言一条未改（`test/route.ts` 适配） | ✅ |
| 场景写法下三个场景的真实调用（generate / rgba / layers）均复测通过 | ✅ |
| 真实：文生图（1K · png · fast · safety_identifier） | ✅ 约 12–14s |
| 真实：图生图（`input_images=1`） | ✅ 约 60s |
| 真实：图生透明 RGBA（不传 `output_format`） | ✅ 返回 `png/transparent`，约 57–60s |
| 真实：图层拆分（底图 + 3 层，含 `name`/`description`/`bounding_box`） | ✅ 约 35s；另有一次上游报 `image content could not be processed`（偶发，见下） |

复跑：`CINDY_LLM_API_KEY=… npm run live:seedream-pro [A B C D]`（会产生费用；`DUMP_DIR=…` 可重新生成脱敏固件）。

### 网关实测规则（2026-12-01，用不计费的探针逐项确认）

| 规则 | 来源 |
|---|---|
| `sequential_image_generation`、`stream:true`、`tools` 被拦：`4000001 … is not supported / stream must be false / web search billing is not configured` | 网关 |
| `size`：`4K`、`auto`、超出像素上限的宽高被拦：`4000001 size is not supported for configured Seedream model` | 网关 |
| `image` 超过 10 张：`4000001 image supports at most 10 input images` | 网关 |
| `guidance_scale`：`not supported by the current model` | 上游 |
| `layer_decomposition_options`：`is only supported for Seedream 5.5 layer_decomposition` | 上游 |
| 图层拆分：`requires exactly one input image`；显式 `宽x高` 被拒，需用档位 | 上游 |
| `background: transparent`：`requires exactly one input image`；`output_format: jpeg` 被拒 `must be png when background is transparent` | 上游 |
| `background` / `output_format` / `optimize_prompt_options.mode` 的取值由上游校验并在报错里给出合法枚举 | 上游 |
| 未知字段（如 `seed`、任意字段）**不报错，被静默忽略** | 上游 |

### 已知行为与坑

- **图层拆分用量不能按尺寸推算**：普通生图/RGBA 符合官方公式 `output_tokens = Σ(宽×高)/256`；图层拆分实测约等于“每张按整张画布计”（两次分别 16344、16366，而按各图尺寸只有约 10942、12050）。对账以 `usage` 为准。
- **图层拆分偶发失败**：同样类型的图，一次成功、一次 `400 the image content could not be processed for layer decomposition`（`accepted=false`，不计费）。SDK 按 `failed/UPSTREAM_REJECTED` 处理，调用方换图或重试。
- **耗时差异大**：文生图 ~13s，图生图/RGBA ~60s，图层拆分 ~35s。
- 图层的 `size` 不等于底图尺寸，坐标以 `bounding_box.absolute`（底图坐标系，像素）为准；`normalized` 在 [0,1000]。

---

## seedream-5-5.ts — Seedream 5.5（搁置）

按官方 5.5 文档建模（含 `layer_decomposition_options`、富文本 OCR、原生 RGBA、`auto` 透明度等 5.5 独有项），离线测试齐全（`test/seedream.test.ts`），
**但真实调用被网关拒绝**：原生透传线只认已登记的网关模型 ID，同一把密钥 `seedream-5-pro` / `-lite` 通过，
`bytedance-seed/seedream-5-5` 返回 `400 {"detail":"This key requires a model or a model-bound resource before inference"}`
（`/v1/models` 里有它，OpenAI 兼容层可文生图，但带图输入被拒、不能做图层拆分）。
待网关登记后运行 `CINDY_LLM_API_KEY=… npm run live:seedream` 验证。

---

## 配置

| 名称 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `BASE_URL` | string | `https://llm-api.cindy.com.cn` | 网关根地址；不带结尾斜杠/查询串，格式不符注册即拒绝 |

覆盖方式：`createExecutor({ config: { BASE_URL: "https://…" } })`、`capabilityConfig: { "image.seedream-5-pro": { BASE_URL } }`，
或用 `envConfig("SEEDREAM_")` 读环境变量 `SEEDREAM_BASE_URL`（两个 live 脚本都如此）。路径由 Schema 固定。
