# 更新日志 / Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 [SemVer](https://semver.org/)（0.x 阶段次版本号可能包含不兼容变更）。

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
