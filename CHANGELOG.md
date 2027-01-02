# 更新日志 / Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 [SemVer](https://semver.org/)（0.x 阶段次版本号可能包含不兼容变更）。

## [Unreleased]

## [0.8.0] — 2027-01-02

### 新增 / Added

- **`IndexedDBStore`**（`@miragari/async-exec/indexeddb`）：浏览器页面与 Worker 的持久化存储，`await IndexedDBStore.open(name)` 打开。用 Web Locks 独占，通过全部一致性用例。重开后自动恢复 `running` 任务，提交途中中断的任务进入 `unknown`，不重发。选项：`exclusive`、`omitDebug`。
- **缺凭证时暂停轮询**：`ExecutorOptions.onCredentialFailure: "wait"`（默认 `"fail"`，行为不变）让缺密钥或被上游以 401/403 拒绝轮询的任务保持 `running`，不发请求、不占并发槽位。新增 `Task.waitingForCredentials`、`executor.resumeWaiting(filter?)`，以及类型 `CredentialWait`、`ResumeWaitingFilter`。暂停和停机时间不计入 deadline。
- `SecretNotFoundError` 新增 `secretName`。新增 `npm run test:browser`。
- **`IndexedDBStore`** (`@miragari/async-exec/indexeddb`): persistent storage for browser pages and workers, opened with `await IndexedDBStore.open(name)`. Exclusive through Web Locks and passes the full conformance suite. Reopening resumes `running` tasks; a submit interrupted in flight becomes `unknown` and is never resent. Options: `exclusive`, `omitDebug`.
- **Pause polling without credentials**: with `ExecutorOptions.onCredentialFailure: "wait"` (default `"fail"`, unchanged), tasks whose poll lacks a secret or is rejected with 401/403 stay `running` without sending requests or holding a concurrency slot. Adds `Task.waitingForCredentials`, `executor.resumeWaiting(filter?)` and the types `CredentialWait` and `ResumeWaitingFilter`. Paused time and downtime do not count toward the deadline.
- `SecretNotFoundError` gains `secretName`. Adds `npm run test:browser`.

### 修复 / Fixed

- 请求已发出、但存储写入失败时，任务改记为 `unknown`（原来是 `failed`，可能诱导重复提交）。存储不可用时不再产生未处理的 Promise 异常。
- When a store write fails after the request went out, the task is now recorded as `unknown` instead of `failed`, which could invite a duplicate submission. An unavailable store no longer causes unhandled promise rejections.

## [0.7.0] — 2026-12-09

### 新增 / Added

- 能力可通过 `policy.minSubmitIntervalMs` 设置两次上游提交之间的最小间隔，通过 `policy.submitRateLimitKey` 让多个能力共享限流桶。轮询仍可并发。
- Set `policy.minSubmitIntervalMs` to space out upstream submissions and `policy.submitRateLimitKey` to share a rate-limit bucket across capabilities. Polling remains concurrent.

## [0.6.0] — 2026-12-07

### 新增 / Added

- **HTTP 传输层扩展钩子（不破坏标准 `fetch` 签名）**：
  - `HttpDriverOptions` 与 `ExecutorOptions` 新增 `resolveFetch?: HttpFetchResolver`（按 `scope` / `capabilityId` / `phase` 动态切换代理或自定义 `fetch`）、`transformRequest?: HttpRequestTransformer`（用于渠道适配：`baseUrl`、鉴权方式、请求头、模型 ID / body 映射，执行顺序严格位于 `validateUrl` SSRF 校验之前）、`transformResponse?: HttpResponseTransformer`（响应清洗与兼容转换）。
  - 导出类型 `HttpHookContext`、`HttpFetchResolver`、`HttpRequestTransformer`、`HttpResponseTransformer`。
  - `DriverContext` 新增 `capabilityId: string`。
- **执行器全生命周期钩子 `ExecutorHooks`**：
  - `ExecutorOptions` 新增 `hooks?: ExecutorHooks | ExecutorHooks[]`，并导出组合器 `composeExecutorHooks()` 及类型 `BeforeSubmitContext`、`BeforeSubmitDecision`、`AttemptResultContext`、`AfterTerminalContext`、`ExecutorHooks`。
  - `beforeSubmit`：在 `idempotencyKey` 去重命中之后、入参校验之前执行；支持 `scopePatch`、`input` 改写或 `reject`（抛出新增的 `SubmitRejectedError`，携带 `code`、`httpStatus`、`retryAfterMs`、`details`），去重命中时不重复触发。
  - `onAttemptResult`：在 `submit` / `poll` 每次尝试完成后回调，便于记录渠道延迟、状态码与熔断指标（异常自动隔离）。
  - `afterTerminal`：在任务落入 `succeeded` / `failed` / `cancelled` / `unknown`（含 `resolve()` 人工终态与校验失败终态）后回调，适用于计费结算、Webhook 推送与审计日志（异常自动隔离）。

## [0.5.1] — 2026-12-07

### 修复 / Fixed

- 修复 `Executor.pollDelay()` 因退避/抖动系数产生浮点毫秒时间戳，在 PostgreSQL `PgStore` 写入 `next_poll_at bigint` 列时触发 `invalid input syntax for type bigint` 的问题；同步在 `PgStore.enc()` 对 `int` / `bigint` 列增加 `Math.round()` 兜底防御，并补齐真库 PostgreSQL 多轮 stateless 轮询回归测试。

## [0.5.0] — 2026-12-07

### 新增 / Added

- **任务级作用域 `TaskScope` 与多租户/多渠道动态解析**：
  - `SubmitOptions`、`Task`、`TaskRecord`、`ArtifactHookContext`、`DriverContext` 与 `ListFilter` 均新增可选 `scope?: TaskScope`（`Record<string, string>`），随任务持久化，重启恢复或无状态轮询时保留；`MemoryStore` / `SqliteStore` / `PgStore` 全面支持 `scope` 落库与精确子集过滤。
  - `SecretProvider` 向后兼容扩展为 `(name, ctx?: ResolveContext)`；`ExecutorOptions` 新增异步 `configProvider?: ConfigProvider`（优先级：`configProvider > capabilityConfig > config > Schema default`），动态返回的值同样经过 Schema 强校验，动态密钥自动纳入 `redact` 脱敏。
  - `ExecutorOptions` 新增 `concurrencyKey` 支持按租户/渠道拆分并发槽位（`worker` 模式）。
  - `httpDriver` 与 `ExecutorOptions` 新增出站安全钩子 `validateUrl?: UrlValidator`（用于防 SSRF：拦截私网/非 HTTPS 地址，直接返回 fatal `CONFIG` 错误、不重试、不进 `unknown`）。
- **无状态多实例模式（`mode: "stateless"`）**：
  - `ExecutorOptions.mode?: "worker" | "stateless"`：无状态模式下不抢占进程内独占锁、不启后台定时器，适配多实例 Serverless / CloudRun 网关。
  - `Executor` 新增显式步进 API：`submitNow()`（无状态立即提交）、`pollOnce()`（带 `nextPollAt` 节流与原子 CAS 租约的按需懒轮询）、`sweepDueTasks()`（供定时触发器使用的兜底巡检，含超时卡死 `submitting` 任务的 `unknown` 安全收敛）。
  - `Store.update()` 新增可选原子条件 `onlyIfSubmitting` 与 `onlyIfNextPollAtLte`，新增可选 `Store.listDue()`；`PgStoreOptions` / `SqliteStoreOptions` 新增 `exclusive?: boolean`（默认 `true`），全部纳入 `store-conformance` 测试套件。

## [0.4.0] — 2026-12-04

### 新增 / Added

- **可组合素材/文件插件管道**：`ExecutorOptions.artifacts` 支持 `ArtifactHooks | ArtifactHooks[]`，新增并导出 `composeArtifactHooks()` 组合函数与完整 `ArtifactHookContext`（含 `taskId`、`capabilityId`、`scenario`、`driver`、`config`、`signal`），开发者可在提交前实时解析输入引用（不污染落库快照）及提取结果后统一归档输出。
- **轮询原生 `unknown` 终态透传**：`CompletionDef.status.map` 与 `default` 支持映射为 `"unknown"`（新增类型 `PollMappedStatus`），轮询阶段遇到远端/嵌套执行器上报结果不明时直接落入原生 `Task.status === "unknown"`（`code: "OUTCOME_UNKNOWN"`）并保留错误目录注释，与防双扣红线完全一致。

## 0.3.0 — 只保留通用 SDK / SDK only

SDK 不再包含任何领域内容。能力定义、Cindy 宿主 driver 和插件拆到独立的仓库，各自发版：
[aigc-capabilities](https://github.com/maoxinxin-xd/aigc-capabilities)（`@miragari/aigc-capabilities`）、
[async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy)（`@miragari/async-exec-cindy`）。

The SDK no longer ships domain content. Capability definitions, the Cindy host driver and the plugin now live in their own repositories and packages.

### 不兼容变更 / Breaking

- `cindy-media` driver 移出核心，改由 `@miragari/async-exec-cindy` 提供，名字改为 `x-cindy-media`（能力定义里的 `execution.driver` 要同步改）。移除的导出：`cindyMediaDriver`、`CINDY_MEDIA_OPERATIONS`、`CindySend` 与类型 `CindyMediaExecutionDef`。内置 driver 现在只有 `http`，元 Schema 里 `execution.driver` 只接受 `http` 或 `x-…`。
- 命令行 `new` 去掉 `--driver cindy-media`；模板的示例字段从 `prompt` 改为 `text`。
- 仓库不再带 `capabilities/` 与 `apps/`（npm 包本来就不含它们）。

### 新增 / Added

- 给 driver 作者的公开 API：`renderTemplate(value, ctx.template)` 与类型 `TemplateContext`，渲染语义与内置 http 完全一致。第三方 driver 只依赖公开 API 就能做成独立的包。
- 命令行 `--driver <包名或文件>`（可重复）：`validate` / `dry-run` / `describe` / `build` 加载第三方 driver（模块默认导出一个无参工厂）。能力用了没加载的 `x-` driver 时，报错会提示用 `--driver`。
- `dry-run` 支持第三方 driver：不调用它的发送逻辑，显示渲染后的 `execution.submit`。
- `validate --skip-evidence`：校验从 npm 安装来的定义时跳过证据路径检查（证据文件留在发布方的仓库里）。
- 内置检查 `count`：统计数组字段里满足条件的元素个数（`where` / `min` / `max` / `label`），用于 “content 数组 + role” 形式的接口。
- skill 新增非 AIGC 的示例 `report.example-poll`（异步导出报表，表格 / PDF 两个场景）。

### 改进 / Changed

- 检查失败的 `error.details[].keyword` 统一为 `check`（原来固定写 `pixelArea`）。
- 入参校验报错更聚焦：`anyOf`（如 content 数组的元素形状）失败时按元素的 `type` 只报对应分支的错误，`const` 报错写出期望值。
- 测试只用中性的样例能力（`test/fixtures/`），不再引用真实上游的定义。

## 0.2.0 — 命令行与 Agent skill / CLI and agent skill

### 新增 / Added

- 命令行工具 `async-exec`（随包发布）：`new` 新建能力（模板本身能通过校验）、`validate` 校验（元 Schema、拼写、模板、场景、规则、错误目录、示例、证据路径）、`dry-run` 预演将要发出的请求（不发送，密钥显示为占位符）、`describe` 输出说明卡、`build [--check]` 生成 / 检查 `CAPABILITY.md` 与规范化 JSON、`skill install` 安装 Agent skill。
- Agent skill `async-exec-capability`（随包发布，位于 `skills/`）：维护能力定义的工作流、字段参考、场景判断、证据与安全验证、检查清单和两个可直接通过校验的示例。
- 仓库根目录 `AGENTS.md`（以及引用它的 `CLAUDE.md`）。

### 改进 / Changed

- 注册时如果必填字段拼错（如 `completoin`），“did you mean” 提示会排在报错最前面，而不是只报 `completion.mode` 不对。

## 0.1.0 — 首个公开版本 / First public release

包名 / Package: `@miragari/async-exec`

### 执行器 / Executor

- 提交即返回 UUID v7 taskId；后台执行、持久化、崩溃恢复。状态：`pending` `running` `succeeded` `failed` `cancelled` `unknown`。
- 结果不明（超时、非幂等接口的 5xx、请求途中进程退出）进入 `unknown`，绝不自动重发；`resolve()` 对账并留下审计记录。
- `clientRequestId` 去重，按（能力, 场景）唯一；并发的重复提交收敛到同一个任务。
- 重试只在确定没发出去、或接口声明幂等时发生；429 按 `Retry-After` 退避。
- 全局与按能力的并发上限；终态任务默认保留 30 天，`unknown` 任务在对账前不清理。
- 每个错误带 `code`、`nextAction`、`acceptedByUpstream`，可由能力错误目录补充 `hint`。

### 能力定义 / Capabilities

- JSON Schema 入参 / 出参，未声明字段一律拒绝；缺省值补全；场景（`能力id#场景`），以及 `pixelArea` 等内置检查。
- 只有引用的模板微语言（`{{input.x}}` `{{secret.X}}` `{{config.X}}` `{{taskId}}` `{{remoteId}}`），注册时静态检查。
- `secrets` / `config` 声明、`rules`（谁保证、证据）、`errors` 错误目录、`verified` 验证状态、`x-*` 扩展字段。
- JSON / YAML / TS 三种写法；元 Schema 随包发布（`@miragari/async-exec/capability.schema.json`）。
- `describe()` 生成能力说明卡，可直接作为 LLM 工具参数。

### 执行方式 / Drivers

- `Driver` 接口；内置 `http`（sync / poll / cancel）与 `cindy-media`（Cindy 插件宿主的媒体直调，sync）。第三方 driver 以 `x-` 命名。

### 存储 / Storage

- `SqliteStore`（`/sqlite`，需要 `better-sqlite3`）、`PgStore`（`/pg`，传入 `pg.Pool` 等兼容连接池）、`MemoryStore`。
- 只支持单实例：存储打开即独占，被占用时抛 `StoreInUseError`。
- `@miragari/async-exec/testing`：`runStoreConformance()` 一致性测试，三个内置存储都通过。

### 运行环境 / Runtimes

- `@miragari/async-exec/core` 可移植核心，不依赖 Node 模块，可用于浏览器与插件沙箱。
- 可插拔校验引擎：缺省 Ajv 运行时编译；禁止 `eval` 的环境用 `generateStandaloneValidators()` + `precompiledEngine()`。

### 要求 / Requirements

- Node.js ≥ 20，仅 ESM。
