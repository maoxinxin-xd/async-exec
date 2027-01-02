# 架构

async-exec 的整体结构，分五张图：[整体分层](#1-整体分层)、[执行通道](#2-执行通道)、[一次任务](#3-一次任务)、[任务状态](#4-任务状态)、[运行环境](#5-运行环境)。
每张图后面列出它对应的源码位置，改代码时顺手核对图是否还准确（见文末[维护约定](#维护约定)）。

字段与写法细节见 [SCHEMA.md](SCHEMA.md)、[SCENARIOS.md](SCENARIOS.md)、[TEMPLATE.md](TEMPLATE.md)。

## 1. 整体分层

```mermaid
flowchart TB
  caller["调用方<br/>应用 / Agent / 插件工具"]

  subgraph core["async-exec 核心（SDK 维护，守边界）"]
    direction TB
    api["公开接口<br/>submit · get · wait · list<br/>cancel · resolve · describe"]
    reg["注册与静态检查<br/>元 Schema · 模板 · 场景 · rules / errors"]
    val["参数校验引擎<br/>Ajv 运行时 ｜ 预编译"]
    sm["任务状态机<br/>重试 · 幂等 · 并发 · 崩溃恢复<br/>结果不明绝不重发"]
    ann["结果提取 · 输出校验<br/>错误分类 + 错误目录注释"]
  end

  caps[("能力定义（开发者维护）<br/>capability.json / .ts")]
  store[("Store 接口<br/>SqliteStore ｜ PgStore<br/>IndexedDBStore ｜ MemoryStore<br/>单实例：打开即独占")]

  subgraph drv["Driver 接口（可替换）"]
    direction TB
    http["http（内置）"]
    x["x-*（独立的包）"]
  end

  caller --> api
  caps --> reg
  api --> val --> sm
  reg -.-> val
  sm <--> store
  sm --> drv
  drv --> ann --> sm
```

SDK 只负责中间这层：任务怎么推进、什么时候重试、错误怎么归类。一个存储同一时间只归一个执行器（单实例，见 [STORES.md](STORES.md)）。
**能力定义**（字段、规则、结果要什么、计费标注）由开发者维护；**怎么把请求发出去**交给 driver。

| 图中模块 | 源码 |
|---|---|
| 公开接口、任务状态机 | `src/executor.ts` |
| 注册与静态检查 | `src/schema.ts`、`src/analyze.ts`、`src/meta-schema.ts`、`src/scenario.ts`、`src/template-lang.ts`、`src/catalog.ts` |
| 参数校验引擎 | `src/validation.ts`（预编译生成：`src/standalone.ts`） |
| 结果提取、错误分类与注释 | `src/executor.ts`、`src/driver.ts`（`classifySubmitStatus` / `classifyPollStatus`）、`src/catalog.ts`（`annotate`） |
| Store | `src/types.ts`（接口与契约）、`src/sqlite-store.ts`、`src/pg-store.ts`、`src/indexeddb-store.ts`、`src/memory-store.ts`；一致性测试 `src/testing/store-conformance.ts`（说明见 [STORES.md](STORES.md)） |
| Driver | `src/driver.ts`（接口）、`src/drivers/http.ts`、`src/drivers/index.ts`；给 driver 作者的 `renderTemplate` 在 `src/template.ts` |
| 能力定义 | 不在本仓库：放在使用方自己的仓库，用 `async-exec build` 生成 `capability.json` / `CAPABILITY.md`（例子见 [aigc-capabilities](https://github.com/maoxinxin-xd/aigc-capabilities)） |

## 2. 执行通道

```mermaid
flowchart TB
  def["能力定义<br/>execution.driver"]
  def -->|"http（缺省）"| d1["http driver（内置）<br/>fetch"]
  def -->|"x-…"| d2["第三方 driver（独立的包）<br/>经 ExecutorOptions.drivers 注册<br/>命令行用 --driver 加载"]
  d1 --> api["HTTP API<br/>同步 / 提交 + 轮询"]
  d2 --> other["宿主通道 · gRPC · CLI · MCP …"]
```

SDK 只内置 http。其他执行方式做成独立的包，driver 名以 `x-` 开头，只依赖 SDK 的公开 API；
同一个上游经两种通道调用时，写两份独立的能力定义，契约和证据各自维护，不共用。

| 图中模块 | 源码 / 位置 |
|---|---|
| http driver | `src/drivers/http.ts`、`src/http.ts` |
| 第三方 driver 命名与替换 | `src/executor.ts`（`ExecutorOptions.drivers`，名字须为 `x-*`） |
| 命令行加载第三方 driver | `src/cli.ts`（`loadDrivers`：默认导出无参工厂） |
| 第三方 driver 的样例 | `test/fixtures/x-echo-driver.ts`；真实例子 [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy)（`x-cindy-media`） |

## 3. 一次任务

```mermaid
sequenceDiagram
  participant C as 调用方
  participant E as Executor
  participant D as Driver
  participant U as 上游
  C->>E: submit(能力#场景, 参数)
  E-->>C: taskId（立即返回）
  Note over E: 补默认值 · 严格校验<br/>失败也给 taskId（VALIDATION）
  E->>E: 写 submitting 标记
  E->>D: submit(定义, ctx)
  D->>U: 发请求
  U-->>D: 响应 / 超时 / 报错
  D-->>E: accepted · rejected · ambiguous · fatal
  alt sync 模式
    E->>E: 提取结果 → succeeded
  else poll 模式
    loop 直到终态
      E->>D: poll(remoteId)
      D->>U: 查询
      U-->>D: 状态
    end
  end
  C->>E: get / wait(taskId)
  E-->>C: 状态 · 结果 · 错误(nextAction, hint)
```

driver 只负责“发出去、拿回来、归类”，返回五种提交结果之一：

| 结果 | 含义 | SDK 的处理 |
|---|---|---|
| `accepted` | 上游已接单 | sync 直接提取结果；poll 记下 `remoteId` 开始轮询 |
| `rejected` | 上游明确拒绝 | 按 `retry` 决定退避重试（如 429）或以失败结束 |
| `ambiguous` | 可能已发出、结果不明 | 幂等则重试，否则进入 `unknown`，**不重发** |
| `fatal` | 配置或环境错误（如模板缺值、插件未获 `media_request` 权限） | 直接失败（通常是 `CONFIG`），不重试 |
| `aborted` | 任务被取消或执行器停止 | 本次执行直接退出；状态由取消流程写入，或由重启后的恢复逻辑接手 |

源码：`src/executor.ts`（`attemptSubmit`、`onAccepted`、`pollOnce`）、`src/driver.ts`（`SubmitResult` / `PollResult`）。

## 4. 任务状态

```mermaid
stateDiagram-v2
  [*] --> pending: submit
  pending --> succeeded: 同步成功
  pending --> running: 异步已接单
  pending --> failed: 校验失败 / 明确拒绝
  pending --> unknown: 超时 / 非幂等 5xx
  pending --> cancelled: cancel
  running --> succeeded: 轮询到完成
  running --> failed: 远端失败 / 超期
  running --> cancelled: cancel
  running --> running: 缺凭证暂停 / resumeWaiting
  unknown --> succeeded: resolve 确认成功
  unknown --> failed: resolve 确认没执行
  unknown --> running: resolve 接上远端任务
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```

- `unknown` 是唯一需要人或外部系统介入的状态：请求可能已被上游接单并计费，SDK **绝不自动重发**，只能经 `resolve()` 给出结论并留下审计记录（`task.resolution`）。
- 同步请求在途时状态仍是 `pending`；用 `submitting`（已发出、在等上游）和 `startedAt` 区分“排队中”和“等上游”。
- 启用 `onCredentialFailure: "wait"` 时，缺凭证的任务仍是 `running`，用 `waitingForCredentials` 区分；它没有定时器，也不占并发槽位（见 [STORES.md](STORES.md#缺凭证时暂停轮询)）。
- 每个错误都带 `nextAction`（`fix_input` / `retry` / `wait` / `ask_user` / `abort`）；能力的错误目录只补 `hint`，不改错误码和状态。

源码：`src/types.ts`（`TaskStatus`、`Task`、`Resolution`）、`src/executor.ts`（`finish`、`resolve`、崩溃恢复 `start`）。

## 5. 运行环境

```mermaid
flowchart TB
  subgraph node["Node 应用 · 主入口 + /sqlite /pg"]
    direction TB
    n1["core 全部能力"]
    n2["SqliteStore ｜ PgStore"]
    n3["registerFile / registerDir"]
    n4["generateStandaloneValidators"]
  end

  subgraph build["沙箱应用的构建期（Node）"]
    direction TB
    b1["能力定义"] --> b2["预编译校验器 .cjs"]
    b2 --> b3["打包（如 esbuild）"]
  end

  subgraph sandbox["受限沙箱（浏览器 / 插件宿主）· 入口 /core /indexeddb"]
    direction TB
    s1["禁止 eval · 没有 Node 内置模块"]
    s2["IndexedDBStore ｜ MemoryStore"]
    s3["precompiledEngine"]
    s4["http 或宿主通道的 x- driver"]
  end

  n4 --> b2
  b3 --> sandbox
```

`@miragari/async-exec/core` 和 `/indexeddb` 不依赖 Node，`npm run check:portable` 会以浏览器平台打包来保证这一点。
沙箱里用不了 Ajv 运行时编译，所以校验代码在构建期生成；预编译与运行时用同一套 Ajv 选项，结果和报错一致（`test/drivers.test.ts` 保证）。

| 图中模块 | 源码 |
|---|---|
| 命令行 | `src/cli.ts`（`async-exec`：new / validate / dry-run / describe / build / skill），入口 `src/bin.ts`；说明见 [skill](../skills/async-exec-capability/SKILL.md) |
| Node 入口 | `src/index.ts`（= `src/core.ts` + 文件加载、预编译生成）；存储 `src/sqlite.ts`（`/sqlite`）、`src/pg.ts`（`/pg`）；测试工具 `src/testing.ts`（`/testing`）。仓库内部用的实现细节在 `src/internal.ts`（不发布） |
| 可移植入口 | `src/core.ts`、`src/indexeddb.ts`；检查脚本 `scripts/check-portable.ts` |
| 沙箱应用的完整例子 | [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) 的 Cindy 插件应用（构建、打包产物测试） |

## 维护约定

- 图用 Mermaid 写在本文件里，GitHub 和多数编辑器可直接渲染；改图只改这里，不另存图片。
- 以下改动需要同步更新对应的图和源码表：新增或删除 driver、Store 实现、任务状态或状态转移、提交结果类型、入口（`core` / `index`）导出范围、命令行的 driver 加载约定。
- 每张图保持在一屏内可读；装不下就拆成新的一节，不要把字缩小。
