# 字段参考

能力定义的每个字段：作用、取值、缺省值、什么时候写、容易犯的错。必填的只有 `id`、`input`、`completion`，以及执行方式 `execution`（或它的简写 `http`）。

目录：[顶层](#顶层) · [input 与 output](#input-与-output) · [模板语言](#模板语言) · [execution](#execution执行方式) · [completion](#completion完成方式) · [policy](#policy策略) · [config 与 secrets](#config-与-secrets) · [scenarios](#scenarios场景) · [rules](#rules规则) · [errors](#errors错误目录) · [verified](#verified验证状态) · [intentMap](#intentmap意图映射) · [hooks](#hooks代码钩子最后手段) · [x- 自定义字段](#x--自定义字段)

## 顶层

| 字段 | 必填 | 作用与取值 |
|---|---|---|
| `$schema` | | 元 Schema 地址，给编辑器补全用；SDK 忽略它的值。`new` 生成的模板已经写好 |
| `schemaVersion` | | 定义格式版本，目前只能是 `1` |
| `id` | ✅ | 能力的唯一名字：字母或数字开头，只含字母、数字和 `. _ : -`，最长 128。约定 `<类别>.<模型或服务>[-<版本>][.<通道>]`，如 `image.seedream-5-pro`、`image.seedream-5-pro.cindy-media`。**不同模型版本、不同执行通道用不同的 id** |
| `version` | | 定义本身的修订号，字符串，缺省 `"1"`。**定义有任何改动就升版本**：同 id 同 version 内容不同会被拒绝注册。任务记录提交时的定义快照，升版本不影响在途任务 |
| `status` | | `experimental` / `stable` / `deprecated`。新能力用 `experimental`，真实调用验证过、规则齐全后改 `stable`；下线改 `deprecated` 并在 `description` 写替代者 |
| `tags` | | 字符串数组，用于分类和筛选，如 `["image", "seedream"]`。同一系列的不同版本用相同的标签归在一起 |
| `description` | | 一句话：做什么、是否计费、结果多久有效。Agent 靠它决定用不用这个能力 |
| `config` | | 部署期配置声明（非密钥，如 base URL），见 [config 与 secrets](#config-与-secrets) |
| `secrets` | | 密钥声明（只有名字和说明，**没有值**），见 [config 与 secrets](#config-与-secrets) |
| `input` | ✅ | 入参 JSON Schema，见 [input 与 output](#input-与-output)。有场景时这里是各场景**共享**的部分 |
| `scenarios` | | 场景：同一能力的几种用法各有一份扁平 Schema，见 [scenarios](#scenarios场景) |
| `intentMap` | | 意图映射：用一个高层字段补全多个底层字段，见 [intentMap](#intentmap意图映射) |
| `output` | | 结果的 JSON Schema。结果（`completion.result` 提取 / 映射之后）不符合时任务失败为 `RESULT_INVALID`。强烈建议写 |
| `execution` | ✅* | 执行方式：`driver` + 该 driver 的请求定义，见 [execution](#execution执行方式) |
| `http` | ✅* | `execution`（driver 为 http）的简写。**和 `execution` 只能写一个**，新定义推荐写 `execution` |
| `completion` | ✅ | 怎么判断完成、怎么取结果，见 [completion](#completion完成方式) |
| `policy` | | 超时、重试、幂等、并发，见 [policy](#policy策略) |
| `rules` | | 文字规则（谁保证、何时验证、证据），见 [rules](#rules规则) |
| `errors` | | 错误目录：把上游错误翻译成给人和 Agent 的提示，见 [errors](#errors错误目录) |
| `verified` | | 整体验证状态，见 [verified](#verified验证状态) |
| `hooks` | | 代码钩子，只能在 TS 里写、不进 JSON，见 [hooks](#hooks代码钩子最后手段) |
| `x-…` | | 你自己的数据（如 `x-billing`），SDK 原样保留、不解释，会出现在说明卡里 |

\* `execution` 与 `http` 二选一，必须有一个。

## input 与 output

`input` 必须是 `type: "object"` 的 JSON Schema（Ajv，draft-07 风格，支持 `format`）。

- **未知字段一律拒绝**：所有没写 `additionalProperties` 的对象都按 `false` 处理，包括嵌套对象。所以**只声明上游确认支持的字段**；上游会静默忽略的字段更不能放进来（调用方会以为它生效了）。
- **`default`**：调用方没传（`undefined`）时补上；显式 `null` 不补。补全优先级：调用方 > 部署层 `defaults` > `intentMap` > Schema `default`。
- **`description`**：每个字段都写。它会出现在说明卡里，是 Agent 填参数的唯一依据。写清单位、取值范围、和其他字段的关系。
- **不做类型转换**：`"5"` 不是整数。
- **`format: "artifact"`**：标记“素材引用”字段（图片、文件等），配合执行器的 `artifacts.resolveInput` 在提交前把引用解析成上游能用的形式。
- 能用 Schema 表达的约束都用 Schema 表达（`enum`、`minimum`、`pattern`、`minItems` / `maxItems`、`minLength`）；算术和跨字段约束用场景的 `checks`；“这种用法下哪些字段必填 / 禁用”用场景，**不要写 `if / then / allOf`**。

`output` 校验的是**最终结果**（`completion.result` 提取或映射之后、结果钩子之后）。只写你在结果里依赖的字段，上游多给的字段不必列出。

## 模板语言

请求里的字符串可以引用值，只有“引用”，没有条件、循环、表达式：

| 写法 | 含义 |
|---|---|
| `{{input}}` | 整个入参（补全缺省值、合入场景固定值之后） |
| `{{input.a.b}}`、`{{input.images.0}}` | 入参里的字段；数字段是数组下标 |
| `{{secret.NAME}}` | 密钥，必须先在 `secrets` 里声明 |
| `{{config.NAME}}` | 部署配置，必须先在 `config` 里声明 |
| `{{taskId}}` | 本任务的 UUID（可做幂等键、追踪 id） |
| `{{remoteId}}` | 上游返回的远端任务 id，**只能用在 `poll` / `cancel`** |
| `{{input.x?}}` | 可选：值缺失时，对象里省略该键、数组里省略该元素、插值里替换为空串 |

- **整串只有一个引用**时保留原始类型：`"n": "{{input.n}}"` 渲染出数字，`"{{input}}"` 渲染出对象。
- **和文本混合**时做字符串插值；**URL 里的插值自动 URL 编码**，但 `config` 的值原样插入（常含 `https://`）。
- 模板是 JSON 结构，只替换值、不拼接 JSON 文本，用户输入里的引号和换行不会破坏请求体。
- 引用了没有声明的字段、`remoteId` 用在提交请求、`{{= …}}` 等表达式，注册时直接报错。可选且无默认值的字段没写 `?` 会给警告。

## execution（执行方式）

`driver` 决定请求怎么发出去，其余字段由该 driver 定义。

### `driver: "http"`（缺省）

| 字段 | 作用 |
|---|---|
| `submit` | 提交请求（必填） |
| `poll` | 轮询请求，`completion.mode` 为 `poll` 时必填 |
| `cancel` | 取消请求（可选）。有它时 `executor.cancel()` 会通知上游，任务的 `remoteCancelled` 记录上游是否确认 |

每个请求的字段：

| 字段 | 作用 |
|---|---|
| `method` | `GET` / `POST` / `PUT` / `PATCH` / `DELETE` |
| `url` | 必须渲染成绝对的 `http(s)` 地址。base URL 用 `{{config.BASE_URL}}`，不要写死 |
| `headers` | 请求头，常见 `Authorization: "Bearer {{secret.API_KEY}}"`。**轮询和取消通常也要带鉴权头** |
| `query` | 查询参数对象；可选引用缺失时省略该参数 |
| `body` | 对象 / 数组按 JSON 发送（没写 `Content-Type` 时自动加 `application/json`）；字符串原样发送；`GET` 请求不发送 body。最常见是 `"{{input}}"` |

`poll` 另有：`intervalMs`（首次间隔，缺省 2000）、`backoff`（间隔倍数，缺省 1.5）、`maxIntervalMs`（间隔上限，缺省 15000）。

### 第三方 driver（`x-…`）

SDK 只内置 http。其他执行方式（宿主通道、gRPC、CLI…）由**独立的包**提供，名字以 `x-` 开头，`execution` 里的字段由该 driver 定义和校验——写法看 driver 包自己的文档（例如 [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) 的 `x-cindy-media`）。

- 运行时：`createExecutor({ drivers: [cindyMediaDriver()] }, caps)` 这样注册。
- 命令行：`validate` / `dry-run` / `describe` / `build` 都加 `--driver <包名或文件>`（可重复），否则会报 `driver "x-…" is not supported`。
- `dry-run` 不会调用第三方 driver 的发送逻辑，只显示渲染后的 `execution.submit`。

## completion（完成方式）

| 字段 | 作用 |
|---|---|
| `mode` | `sync`：提交的响应就是结果。`poll`：提交拿到远端 id，之后轮询到终态 |
| `remoteId` | poll 必填：从**提交响应**取远端任务 id 的路径，如 `$.id` |
| `status.path` | poll 必填：从**轮询响应**取状态的路径 |
| `status.map` | poll 必填：上游状态值 → `running` / `succeeded` / `failed` / `unknown`。**把上游所有可能的状态都列出来** |
| `status.default` | map 里没有的值按什么处理。缺省：失败为 `RESULT_INVALID`（不会无限轮询）。只有确认上游会出现无法枚举的中间状态时才写 `running` |
| `result` | 结果取哪里：路径（如 `$.data`），或字段映射 `{ "url": "$.data[0].url", "provider": { "const": "x" } }`。缺省取整个响应体。映射里路径不存在的字段会被省略 |
| `error` | 远端失败时取错误信息的路径 |
| `progress` | 进度路径，值需在 0..1 |

**路径只支持确定的位置**：`$`、`.key`、`['key']`、`[0]` 的组合。不支持通配 `*`、递归 `..`、过滤、切片。

## policy（策略）

| 字段 | 缺省 | 作用与选择 |
|---|---|---|
| `idempotent` | `false` | 同一个请求重发是否安全（不会重复执行 / 扣费）。**生成类、按次计费的接口填 `false`**：结果不明时任务进入 `unknown`，绝不重发。只有上游明确保证幂等（如支持幂等键）才填 `true` |
| `idempotencyKeyHeader` | | 把 taskId 放进这个请求头作为幂等键。只在 `idempotent: true` 时有意义 |
| `rejectOn5xx` | `false` | 上游保证 5xx 一定代表“没接单”时填 `true`，非幂等接口也可以重试 5xx。没有明确保证不要填 |
| `submitTimeoutMs` | 60000 | 单次提交请求的超时。同步接口要覆盖最慢的正常耗时（生成类常需要 120–180 秒）；超时后非幂等任务进入 `unknown` |
| `pollTimeoutMs` | 30000 | 单次轮询请求的超时 |
| `cancelTimeoutMs` | 15000 | 取消请求的超时 |
| `deadlineMs` | 600000 | 从开始提交算起的总时限，超过则失败为 `TIMEOUT`（并尽力取消远端）。要大于 `submitTimeoutMs` |
| `maxSubmitAttempts` | 3 | 提交的最多尝试次数（只在确定没发出去、429、或允许重试时才会重试） |
| `retryBaseMs` / `retryMaxMs` | 500 / 10000 | 退避的起始和上限；429 优先按 `Retry-After` |
| `maxPollFailures` | 10 | 连续轮询失败多少次后放弃 |
| `concurrency` | 不限 | 这个能力同时在途的任务上限（另有全局上限 `maxConcurrency`，缺省 32）。按上游限流设置 |
| `minSubmitIntervalMs` | 不限 | 同一限流桶内两次 `submit` 远端提交之间的最小间隔毫秒数（只节流提交，不影响提交后的并发轮询） |
| `submitRateLimitKey` | 能力 `id` | 提交限流桶键；共享同一上游频控窗口的多个能力填相同键即可共用节流桶（宿主还可通过 `ExecutorOptions.submitRateLimitKey` 按租户/渠道细分） |

## config 与 secrets

**`config`**：部署期配置（非密钥），模板里用 `{{config.NAME}}`。名字由字母、数字、下划线组成，不能以数字开头；约定用大写（`BASE_URL`）。

| 字段 | 作用 |
|---|---|
| `type` | `string`（缺省）/ `number` / `boolean`；环境变量传进来的字符串会按它转换 |
| `default` | 缺省值。**没有 default 的项是必填的**，部署时不提供就无法注册 |
| `required` | 设为 `false` 表示可选（引用处写 `{{config.X?}}`） |
| `description` | 是什么、填什么 |
| `pattern` | 仅 string：正则，自己写 `^…$`。base URL 推荐 `^https?://[^\s?#]*[^/\s?#]$`（不带结尾斜杠、查询串） |
| `enum` | 允许的取值 |

取值优先级：执行器的 `capabilityConfig[能力 id]` > 全局 `config` > `default`。每次发请求时读取，不进任务快照。

**`secrets`**：模板里用 `{{secret.NAME}}`，用到的每个密钥都要先声明。值只在发请求时从执行器的 `SecretProvider`（如 `envSecrets()`）取，不落库；响应和结果里出现的密钥明文会被打码。

| 字段 | 作用 |
|---|---|
| `description` | 是什么密钥、去哪里获取。缺失时的报错会带上它 |
| `required` | 缺省 `true`；`false` 表示可选（引用处写 `{{secret.X?}}`） |

## scenarios（场景）

同一能力的几种用法，**字段规则不同时**才拆（判断方法见 [scenarios.md](scenarios.md)）。定义了场景后，调用必须写 `能力id#场景名`。每个场景 = 共享的 `input` + 下面的增量，由 SDK 合成一份扁平 Schema。

| 字段 | 作用 |
|---|---|
| `summary` | 一句话：这个场景做什么 |
| `when` | 什么时候用、什么时候不该用（和其他场景怎么选） |
| `input.required` | **替换**共享的 `required`。不写则沿用共享 `required` 里仍然存在的字段 |
| `input.properties` | 按键覆盖或新增共享字段（同名字段整体替换，不是合并） |
| `omit` | 从共享字段里去掉这些（这个场景里禁止传） |
| `fixed` | 固定值：校验通过后由 SDK 合入最终入参，调用方不能传也不必传。用来表达“开关”，如 `{ "layer_decomposition": true }`。不能和本场景可见的字段重名 |
| `checks` | 内置检查（算术、跨字段约束），见下表 |
| `example` | 最小可用示例。**注册时按本场景完整校验**，写错直接拒绝注册。`dry-run` 缺省就用它 |
| `x-…` | 场景级自定义字段，覆盖能力级同名键 |

内置检查（写在 `checks` 数组里），`kind` 决定检查类型：

| 字段 | 作用 |
|---|---|
| `kind` | `pixelArea`：检查 `宽x高` 字符串的总像素与宽高比，不是 `宽x高` 形式的值（如档位 `1K`）跳过，交给 Schema。`count`：统计数组字段里满足条件的元素个数 |
| `field` | 要检查的入参字段，如 `size`（pixelArea）、`content`（count，必须是数组字段） |
| `min` / `max` | pixelArea：总像素下限 / 上限；count：元素个数下限 / 上限（非负整数）。都含端点，至少写一个 |
| `ratio` | 仅 pixelArea：宽 / 高 的范围 `[最小, 最大]`（含端点），如 `[0.0625, 16]` 表示 1/16 到 16 |
| `where` | 仅 count：按元素的顶层键筛选，值相等或在列表里，如 `{ "role": "first_frame" }`、`{ "type": ["image_url", "video_url"] }`；不写统计全部元素 |
| `label` | 仅 count：报错里对这类元素的称呼，如 `"first-frame images"`，报错形如 `content has 2 first-frame images; expected exactly 1` |

例：`{ "kind": "pixelArea", "field": "size", "min": 921600, "max": 4624220, "ratio": [0.0625, 16] }`；
`{ "kind": "count", "field": "content", "where": { "role": "first_frame" }, "min": 1, "max": 1, "label": "first-frame images" }`。

**“content 数组 + role”形式的接口**（Seedance、MiniMax H3、万相 3.0 等）：输入直接用官方的 `content` 数组，元素形状用 `items: { anyOf: [...] }` 列出（每种形状显式写 `additionalProperties: false`，严格化不会深入 `anyOf`），各场景只允许该用法的 role，个数约束用 `count`。不要试图把它拆成扁平字段再用模板拼回数组——模板没有循环。参考 [aigc-capabilities](https://github.com/maoxinxin-xd/aigc-capabilities) 的 `capabilities/_shared/seedance-2-5.ts`。

场景名用小写单词：`generate`、`edit`、`layers`、`rgba`。场景**不能**单独改执行方式、完成方式、策略、出参、版本和验证状态，这些是整个能力共用的。

## rules（规则）

给人和 Agent 读的规则，每条说明**由谁保证**、**何时验证**、**证据在哪**。字符串是最简写法（等于 `enforcedBy: "none"`），推荐写成对象：

| 字段 | 作用 |
|---|---|
| `text` | 一句自然语言规则（必填）。写清现象和后果，如“image 最多 10 张（网关：at most 10 input images）” |
| `fields` | 涉及的入参字段。必须是某个场景里真实存在的字段（可以是场景的固定值），改名时会被静态检查抓到。上游拒绝、因而没放进 Schema 的字段**不能**写在这里，只写在 `text` 里 |
| `scenarios` | 只适用于这些场景 |
| `enforcedBy` | `sdk`：SDK 在提交前就会拦（Schema / 场景 / 检查）；`gateway` / `upstream`：只有网关 / 上游才会拦（请求会发出去，可能计费）；`none`：仅说明。缺省 `none` |
| `verified` | 最近一次验证的日期，`YYYY-MM-DD` |
| `evidence` | 证据：项目里的相对路径（测试、固件，可带 `#片段`）或 `http(s)` 链接。相对路径必须存在，`validate` 会检查 |

## errors（错误目录）

把上游的错误翻译成提示。**只做注释，不改行为**：不改变错误码、任务状态、重试与幂等逻辑。按声明顺序匹配，**第一个命中的生效**，具体的条目写在前面。

| 字段 | 作用 |
|---|---|
| `id` | 条目名，会出现在任务的 `error.rule` 里，便于统计 |
| `match.status` | HTTP 状态码，单个或数组 |
| `match.contains` | 响应体文本包含（不区分大小写）。匹配的是**打码后**的文本 |
| `match.regex` | 响应体文本匹配的正则 |
| `match.json` | `{ "path": "$.code", "equals": 4000001 }`：响应 JSON 某个确定路径的值等于 |
| `scenarios` | 只对这些场景生效 |
| `hint` | 给人和 Agent 的提示（必填）：发生了什么、是否计费、下一步怎么做 |
| `nextAction` | `fix_input` / `retry` / `wait` / `ask_user` / `abort`，覆盖缺省建议 |
| `retryable` | 调用方重新提交一个新任务是否有意义（建议性） |

`match` 里写的条件要同时满足；至少写一个条件。对结果不明（`OUTCOME_UNKNOWN`）的错误只会附上 `hint`，不能改成可重试，避免重复计费。第三方 driver 的错误文本格式由该 driver 决定（例如 `x-cindy-media` 的宿主错误是 `"<错误码>: <信息>"`，可用 `regex: "^(QUOTA|…)"` 匹配）。

## verified（验证状态）

| 字段 | 作用 |
|---|---|
| `date` | 最近一次整体验证的日期 `YYYY-MM-DD`（必填） |
| `evidence` | 证据路径或链接，规则同 `rules[].evidence` |
| `notes` | 验证了什么、**没验证什么**（例如“图生图已实测，多图融合未实测”） |

## intentMap（意图映射）

用一个高层字段补全多个底层字段：`{ "tier": { "best": { "quality": "high", "steps": 50 } } }`。调用方传 `tier: "best"` 时补上 `quality` 和 `steps`，但**只补调用方 / 部署层没给的字段**。注册时检查：触发字段（`tier`）必须在 `input` 里声明，触发值（`best`）必须在它的 `enum` 里，补丁里的字段也必须存在。

## hooks（代码钩子，最后手段）

只能在 TS 定义里写，**不可移植**：不进 JSON、不进任务快照，其他语言实现和 Agent 都看不到它的逻辑。必须附 `description`。能用场景、`checks`、`completion.result` 映射表达的，不要用钩子。

| 钩子 | 作用 |
|---|---|
| `hooks.validate` | `{ description, run(input, { scenario }) }`，返回问题列表（空 = 通过） |
| `hooks.result` | `{ description, run(result, { body, input, scenario, taskId }) }`，返回最终结果（如自定义计费字段）；在 `output` 校验之前运行 |

## x- 自定义字段

能力、场景、规则、错误条目这几层允许 `x-` 开头的键，存你自己的数据：计费说明（`x-billing`）、模型版本（`x-model-version`）、负责人等。SDK 原样保留、不解释，说明卡里透出。其他位置出现未知键会被当成拼写错误拒绝。
