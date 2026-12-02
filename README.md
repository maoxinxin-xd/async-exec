# async-exec

Schema 驱动的统一异步执行器（TypeScript，嵌入式；存储可换：SQLite 默认，也支持 PostgreSQL 与内存；有可在浏览器/插件沙箱里运行的可移植核心）。
开发者用 Schema 声明能力；调用方传符合 Schema 的参数，**立即拿到一个 uuid taskId**；
无论上游是同步还是异步，都在后台推进，通过 `get / wait / list / cancel` 查询。

整体结构图见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（分层、执行通道、一次任务的时序、任务状态、运行环境）。

```ts
import { createExecutor, SqliteStore, defineCapability, envSecrets } from "async-exec";

const gen = defineCapability({
  id: "image.generate",
  input: {
    type: "object",
    required: ["prompt"],
    properties: {
      prompt: { type: "string" },
      tier: { enum: ["draft", "best"] },
      quality: { enum: ["low", "high"], default: "low" },   // 缺省值
    },
  },
  intentMap: { tier: { draft: { quality: "low" }, best: { quality: "high" } } },
  output: { type: "object", required: ["url"] },
  http: {
    submit: { method: "POST", url: "https://api.example.com/v1/images",
              headers: { Authorization: "Bearer {{secret.EXAMPLE_KEY}}" },
              body: { prompt: "{{input.prompt}}", quality: "{{input.quality}}" } },
    poll:   { method: "GET", url: "https://api.example.com/v1/images/{{remoteId}}", intervalMs: 2000 },
    cancel: { method: "DELETE", url: "https://api.example.com/v1/images/{{remoteId}}" },
  },
  completion: {
    mode: "poll",                       // 或 "sync"
    remoteId: "$.id",
    status: { path: "$.state", map: { queued: "running", running: "running", done: "succeeded", error: "failed" } },
    result: "$.output", error: "$.message", progress: "$.progress",
  },
  policy: { idempotent: false, deadlineMs: 600_000, concurrency: 4 },
});

const ex = await createExecutor(
  { store: new SqliteStore("./tasks.db"), secrets: envSecrets() },
  [gen],
);

const { taskId } = await ex.submit("image.generate", { prompt: "a cat", tier: "best" });
const task = await ex.wait(taskId, { timeoutMs: 30_000 }); // 或自己轮询 ex.get(taskId)
```

## 状态

`pending → running → succeeded | failed | unknown | cancelled`

`unknown` = 提交请求可能已被上游接受但结果不明。**绝不自动重发**（生成类接口通常收费）。

同步模式下请求在途时状态仍是 `pending`；用任务上的 `submitting`（已发出、在等上游）和 `startedAt` 区分“排队中”和“等上游”。

## 已定的行为

| 主题 | 规则 |
|---|---|
| taskId | 纯 UUID v7（无前后缀，按时间有序）；`idempotencyKeyHeader` 可把它作为幂等键发给上游 |
| 默认值 | 调用方 > 部署层 `defaults` > `intentMap` > Schema `default`；只补 `undefined`，显式 `null` 不补；任务里存补全后的入参 |
| 校验 | Ajv，不做类型转换；**未声明 additionalProperties 的对象一律拒绝未知字段**（`allOf`/`$ref` 同层需自行声明）；失败也返回 taskId（`failed/VALIDATION`） |
| 重试 | 只在“确定没发出去”（连接被拒/DNS）或 429 时重试；`idempotent: true` 才重试超时/5xx；其余结果不明→`unknown` |
| `rejectOn5xx` | 上游保证 5xx=未接单时设为 true，非幂等接口也可重试 5xx |
| 轮询 | 请求失败退避重试，连续失败超 `maxPollFailures` 才终止；未映射的远端状态 → `failed/RESULT_INVALID`（不会无限轮询） |
| 取消 | 有 `http.cancel` 就调用，`remoteCancelled` 记录远端是否确认；pending 直接取消 |
| 崩溃恢复 | 发请求前写 `submitting` 标记。重启：`running`→恢复轮询；`submitting`→幂等则同 taskId 重发，否则 `unknown`；`pending`→正常执行 |
| 单实例 | 一个存储同一时间只能由一个执行器使用（多进程 / 多机共享同一个库**不支持**）；打开时独占，被占用抛 `StoreInUseError`。见 [docs/STORES.md](docs/STORES.md) |
| 去重 | `clientRequestId` 按（能力, 场景）唯一；并发的重复提交收敛到同一个任务，只发一次请求 |
| 配置 | `{{config.X}}`：声明在能力里，注册时校验；URL 插值里原样插入；每次请求时读取、不进快照 |
| 密钥 | 经 `SecretProvider` 取用，不落库；`debug` 快照与 `result` 里出现的密钥明文会被打码为 `***` |
| 版本 | 任务保存提交时的能力快照；同 id 同版本不同内容的重复注册会被拒绝 |
| 并发 | 全局 `maxConcurrency`（默认 32）+ 每能力 `policy.concurrency` |
| 保留 | 终态任务默认保留 30 天 |

## 模板与静态检查

模板是一门**只有“引用”的微语言**：`{{input.x}}`（整串保留类型）、`"a-{{input.x}}"`（插值，URL 内自动编码）、
`{{input.x?}}`（可选，缺失则省略该键）、`{{secret.NAME}}`、`{{config.NAME}}`（部署期配置，如 base URL）、`{{taskId}}`、`{{remoteId}}`（仅 poll/cancel）。
条件、循环、过滤器、表达式一律拒绝；`{{= … }}` 预留给将来的声明式表达式层。完整规范见 [docs/TEMPLATE.md](docs/TEMPLATE.md)。

`register()` 会在注册时做静态检查，一次列出所有问题并给出精确位置：
语法错误、引用了入参里没声明的字段、`{{remoteId}}` 用在提交请求里、非法 URL 前缀、非法提取路径、`intentMap` 不自洽
都会**拒绝注册**；“可选字段没写 `?`”“声明了但没用到的入参”只给**警告**。
返回值 `{ warnings, inputRefs, secrets, config }` 可用来检查 `SecretProvider` 与部署配置是否齐全。

**部署期配置**：能力用 `config: { BASE_URL: { default, pattern, … } }` 声明，用 `{{config.BASE_URL}}` 引用；
`createExecutor({ config, capabilityConfig })`（或 `config: envConfig("MYAPP_")`）按环境提供。优先级 能力专属 > 全局 > 默认值；
缺失/类型/格式问题在**注册时**就拒绝；每次发请求时读取、不进任务快照。详见 [docs/TEMPLATE.md](docs/TEMPLATE.md)。

响应字段提取只支持确定性路径子集（`$`、`.key`、`['key']`、`[0]`），不支持通配、递归、过滤。

## 素材钩子（可选）

`ExecutorOptions.artifacts`：`resolveInput`（提交前解析素材引用，不改写落库入参）、
`materializeOutput`（提取结果后、校验 output 前归档）。Schema 里可用 `format: "artifact"` 标记素材字段。

## v1 边界

- 内置 driver：`http`（sync / poll）与 `cindy-media`（sync）；第三方可按 `Driver` 接口接入（名字以 `x-` 开头）。webhook 留到 v2。
- 代码钩子（结果钩子 / 校验钩子）只作为最后手段，不可移植、不进 JSON 定义；声明式表达式层 `{{= … }}` 预留给将来。
- **只支持单实例**：一个存储同一时间只能由一个执行器使用。这不是换一个 Store 能解决的——执行器启动时会接管存储里所有未完成的任务，
  排队、并发上限、完成通知、取消信号都在进程内；横向扩展需要在执行器里加任务认领与租约，目前不做。原因与做法见 [docs/STORES.md](docs/STORES.md)。
- `better-sqlite3` 是原生模块，打包进插件时需要带上对应平台的二进制；插件沙箱里用 `MemoryStore`。

## 标准结构与边界

能力定义是**开发者维护的纯数据**（`capability.json` / `.yaml`）。SDK 只维护最核心的东西并把边界守死：任务生命周期、请求执行与重试/幂等、
入参严格校验、**错误分类**、密钥隔离、注册时的静态检查。边界之内的业务语义由开发者自己决定：任务结果里要什么字段
（`completion.result` 映射，或最后手段的结果钩子）、计费怎么标注（`x-billing` 等 `x-*` 自定义字段，SDK 原样保留、不解释）、
规则文字（`rules`，带 `enforcedBy`、验证日期与证据）、错误怎么向人/agent 解释（`errors` 错误目录，**只注释、不改行为**）。
每个错误都带默认 `nextAction`（`fix_input` / `retry` / `wait` / `ask_user` / `abort`）。
密钥必须先在 `secrets` 里声明（只有名字与说明），启动时 `await executor.verifySecrets()` 检查是否齐全（只报名字、不返回值）；
执行方式写 `execution`：`driver` 可以是 `http`（`http` 是它的简写）、`cindy-media`（Cindy 插件宿主的媒体直调），或按 `Driver` 接口接入的第三方 `x-*`。
结果不明（`unknown`）的任务**绝不自动重发**，出口是人/外部到上游核对后调用 `executor.resolve()`：确认成功（带结果）、确认没执行（可安全重提）、或接上远端任务继续轮询，并留下审计记录。
元 Schema 在 [`schema/capability.schema.json`](schema/capability.schema.json)，编辑器可据此补全；`registerFile(executor, path)` / `registerDir(executor, dir)` 直接加载 JSON/YAML（Node 入口）。
完整说明见 [docs/SCHEMA.md](docs/SCHEMA.md)。

## 场景（Scenarios）

一个能力常有几种用法（例如 5-pro：文生图 / 图层拆分 / 图生透明），各自的必填、可选、禁用字段不同。
SDK 不用 `allOf / if / then`，而是让每种用法拥有自己的**扁平 Schema**：没声明的字段就不允许，`fixed` 字段由 SDK 自动合入，
调用写成 `image.seedream-5-pro#layers`。定义仍是纯数据，报错能指出“这个字段在哪个场景可用”，
`describe()` / `listCapabilities()` 直接给出可作为 LLM 工具参数的扁平 Schema。
算术类约束用内置检查 `pixelArea`；极少数复杂逻辑可用代码钩子（最后手段，不可移植、必须附文字说明）。
详见 [docs/SCENARIOS.md](docs/SCENARIOS.md)。

## 能力 Schema

`capabilities/` 下是真实能力的定义与验证记录，可作为写新能力的参照：一个能力一个目录，`capability.json` 是权威定义（纯数据，也可写 YAML），
`CAPABILITY.md` 由定义生成，`fixtures/` 是真实响应固件。目前有 `image.seedream-5-pro`（http 直连网关；✅ 真实调用验证：文生图、图生图、图层拆分、RGBA）和 `image.seedream-5-pro.cindy-media`（经 Cindy 插件宿主；✅ 文生图、单图生图经验证插件真实生成，字段边界经不计费探针确认）。两者同源但各自独立维护。
约定与新增流程见 [capabilities/README.md](capabilities/README.md)。

## 存储

| 存储 | 入口 | 持久化 |
|---|---|---|
| `SqliteStore`（默认） | `async-exec` | 文件 |
| `PgStore` | `async-exec`（传入 `pg.Pool`，不强制依赖 `pg`） | PostgreSQL |
| `MemoryStore` | `async-exec/core` | 否 |

三者跑同一套一致性测试。自己实现 `Store`（如 MySQL、Redis）时用 `async-exec/testing` 的 `runStoreConformance()` 验证。
详见 [docs/STORES.md](docs/STORES.md)。

## 在插件沙箱里运行

`import … from "async-exec/core"` 不依赖 Node：用 `MemoryStore` 存任务；沙箱禁止 `eval` 时，用构建期生成的预编译校验器
（`generateStandaloneValidators` + `precompiledEngine`），结果与运行时 Ajv 一致。
[`apps/cindy-plugin/`](apps/cindy-plugin/) 是仓库里维护的 Cindy 插件应用（Seedream 5 Pro，经宿主媒体直调）。详见 [docs/SCHEMA.md](docs/SCHEMA.md#执行方式-execution-与-driver)。

## 仓库结构

| 目录 | 内容 |
|---|---|
| `src/` | SDK 本体（npm 包 `async-exec`，发布时只带 `dist/`、`schema/`） |
| `capabilities/` | 能力定义与验证记录（见上） |
| `apps/cindy-plugin/` | Cindy 插件应用（npm workspace，私有，不发布） |
| `docs/` | 规范、[存储](docs/STORES.md)与[架构图](docs/ARCHITECTURE.md) |
| `schema/` | 能力定义的元 Schema |

## 开发

```
npm test                 # SDK：394 个用例，使用本地 mock 厂商（test/mock-vendor.ts）与模拟宿主
npm run test:pg          # PgStore：起一个临时 PostgreSQL 跑一致性测试，结束后删除（需要本机装有 PostgreSQL）
npm run check:portable   # 可移植核心不得引入 Node 专属模块
npm run build

npm run test:apps        # 各应用：构建 + 测试（含在禁止 eval 的环境里跑打包产物）
npm run typecheck:apps
npm run app:cindy:build  # 只构建 Cindy 插件 → apps/cindy-plugin/plugin/
```

## 安全须知

- **永远不要把密钥写进 Schema、测试或配置文件。** 密钥只通过 `SecretProvider`（如 `envSecrets()`）在发请求时取用，不会落库，响应与日志里出现的密钥明文也会被打码。
- `scripts/live-*.ts` 会真实调用并产生费用，密钥通过环境变量传入：`CINDY_LLM_API_KEY=... npm run live:seedream-pro`。
- 仓库里的 `capabilities/*/capability.json` 是示例/测试定义，默认 `BASE_URL` 指向作者测试用的网关，请用 `config` 覆盖成你自己的地址。

## 许可证

[MIT](LICENSE) © maoxinxin-xd
