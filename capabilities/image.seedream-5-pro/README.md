# image.seedream-5-pro — Seedream 5.0 pro（火山方舟直连）

> 场景、字段、规则、错误目录等**由定义生成**的内容见 [CAPABILITY.md](CAPABILITY.md)，不在这里重复。
> 这里只写叙述：依据、怎么复跑、与旧版的区别。

- 接口：`POST {BASE_URL}/images/generations`，`Authorization: Bearer <ARK_API_KEY>`，同步返回。
- 配置与密钥：`config.BASE_URL`（缺省 `https://ark.cn-beijing.volces.com/api/v3`）、`secret.ARK_API_KEY`。
- 模型：`doubao-seedream-5-0-pro-260628`，由定义固定写进请求体，调用方不传 `model`。
- 依据：官方文档（2026-12-02 查阅）
  [图片生成 API](https://ark.volcengine.com/region:cn-beijing/docs/image-generation-api)、
  [Seedream 5.0 pro](https://ark.volcengine.com/region:cn-beijing/docs/seedream-5-0-pro)、
  [错误码](https://ark.volcengine.com/region:cn-beijing/docs/error-codes)。

### 场景

| 地址 | 做什么 | 固定值 |
|---|---|---|
| `image.seedream-5-pro#generate` | 文生图 / 图生图 / 多图融合（参考图 0–10 张） | — |
| `image.seedream-5-pro#layers` | 拆成 1 张底图 + 最多 16 个透明图层 | `layer_decomposition: true` |
| `image.seedream-5-pro#rgba` | 图生透明 RGBA（恰好 1 张带透明通道的图） | `background: "transparent"` |

三种用法在官方接口里是同一个请求体的不同开关，但字段规则互相冲突（图层拆分传 `background` 会报错、5.0 pro 的透明输出只能单图且只能 png），所以拆成三个场景。

### 验证状态

| 项 | 状态 |
|---|---|
| 注册静态检查、生成物同步 | ✅ |
| 离线：请求形状、场景边界、官方错误码映射、429 / 5xx 策略（`test/seedream-pro.test.ts`，响应按官方示例） | ✅ |
| 真实调用 | ⏳ 尚未进行，所以 `status: experimental`、没有 `verified` |

复跑真实调用（**会产生费用**）：

```bash
ARK_API_KEY=… npm run live:seedream-pro            # A 文生图 → B 图生图 → C 图生透明 → D 图层拆分
ARK_API_KEY=… npm run live:seedream-pro -- E       # 不计费：参考图地址不可下载时的错误形态
DUMP_DIR=capabilities/image.seedream-5-pro/fixtures ARK_API_KEY=… npm run live:seedream-pro   # 同时存脱敏固件
```

真实调用通过后：把固件放进 `fixtures/`，给 `upstream` 规则补 `verified` 与证据，定义加 `verified`，状态改为 `stable`。

### 和旧版（经 Cindy LLM 网关）的区别

早期验证 SDK 时写过一份经 Cindy LLM 网关调用的定义，已归档到 [`archive/image.seedream-5-pro.cindy-gateway/`](../../archive/image.seedream-5-pro.cindy-gateway/)。那份定义里的“网关实测规则”只对网关成立：

| | 网关版（已归档） | 直连版（本目录） |
|---|---|---|
| 地址 / 密钥 | `llm-api.cindy.com.cn/volcengine/api/v3/…`，`CINDY_LLM_API_KEY` | 方舟官方地址，`ARK_API_KEY` |
| 模型 | 网关别名 `bytedance-seed/seedream-5-pro`，作为入参 `model` | 官方 ID，由定义固定 |
| 图层拆分的 `size` | 网关不接受 `auto` | 官方支持 `auto`，且是缺省值 |
| 错误 | 网关自己的错误形态（如 `4000001`） | 官方错误码（`InputImageSensitiveContentDetected.PrivacyInformation`、`ModelNotOpen` 等） |
