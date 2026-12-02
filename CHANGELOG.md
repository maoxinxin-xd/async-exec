# 更新日志 / Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 [SemVer](https://semver.org/)（0.x 阶段次版本号可能包含不兼容变更）。

## 未发布 / Unreleased

### 新增 / Added

- 内置检查 `count`：统计数组字段里满足条件的元素个数（`where` / `min` / `max` / `label`），用于 “content 数组 + role” 形式的接口（Seedance、MiniMax H3、万相 3.0 等）。
- 能力 `video.seedance-2-5`、`video.seedance-2-5-flash`（火山方舟直连）：文生、首帧、首尾帧、全模态参考、视频编辑、视频延长 6 个场景；按官方文档编写，尚未真实调用验证。
- 能力 `image.seedream-5-pro` 改为直连火山方舟官方接口（`ARK_API_KEY`，模型 `doubao-seedream-5-0-pro-260628`）：`generate` / `layers` / `rgba` 三个场景，规则与错误目录按官方文档和错误码重写；图层拆分支持 `size=auto`。按官方文档编写，尚未真实调用验证（`experimental`）。

### 移除 / Removed

- 原经 Cindy LLM 网关的 `image.seedream-5-pro`（早期验证 SDK 的产物）归档为 `archive/image.seedream-5-pro.cindy-gateway/`（id 改为 `image.seedream-5-pro.cindy-gateway`，`deprecated`），不再属于能力目录；它的真实调用固件仍作为 SDK 回归测试样本（`test/seedream-gateway.test.ts`）。用到网关地址、`CINDY_LLM_API_KEY` 或入参 `model: "bytedance-seed/seedream-5-pro"` 的调用方，请改用直连定义，或在 Cindy 插件里使用 `image.seedream-5-pro.cindy-media`。

### 改进 / Changed

- 检查失败的 `error.details[].keyword` 统一为 `check`（原来固定写 `pixelArea`）。
- 入参校验报错更聚焦：`anyOf`（如 content 数组的元素形状）失败时按元素的 `type` 只报对应分支的错误，`const` 报错写出期望值。例如 role 写错只报 `/content/0/role must be "first_frame"`。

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
