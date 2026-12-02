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
  store[("Store 接口<br/>SqliteStore ｜ PgStore ｜ MemoryStore<br/>单实例：打开即独占")]

  subgraph drv["Driver 接口（可替换）"]
    direction TB
    http["http"]
    cm["cindy-media"]
    x["x-* 第三方"]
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
| Store | `src/types.ts`（接口与契约）、`src/sqlite-store.ts`、`src/pg-store.ts`、`src/memory-store.ts`；一致性测试 `src/testing/store-conformance.ts`（说明见 [STORES.md](STORES.md)） |
| Driver | `src/driver.ts`（接口）、`src/drivers/http.ts`、`src/drivers/cindy-media.ts`、`src/drivers/index.ts` |
| 能力定义 | `capabilities/*/capability.ts` → 生成 `capability.json` / `CAPABILITY.md` |

## 2. 执行通道

```mermaid
flowchart TB
  subgraph defs["两份独立的能力定义（同源不共用）"]
    direction TB
    c1["image.seedream-5-pro<br/>config: BASE_URL · secrets: ARK_API_KEY<br/>场景：generate / layers / rgba"]
    c2["image.seedream-5-pro.cindy-media<br/>无 config · 无 secrets<br/>场景：generate（Guide 字段）"]
  end

  c1 --> d1["http driver<br/>fetch"]
  c2 --> d2["cindy-media driver<br/>cindy.send(media_request)"]

  d2 --> host["Cindy 宿主<br/>注入 model · 管凭证与计费"]
  host --> gw["模型网关"]
  d1 --> ark["火山方舟官方接口<br/>/api/v3/images/generations"]
  gw --> ark
  ark --> up["Seedream 5.0 pro"]

  x["x-* 第三方 driver<br/>CLI · MCP · gRPC …"] -.-> other["其他执行方式"]
```

两条通道最后到的是同一个模型，但各自的契约不同：直连方舟可用图层拆分、透明背景；经宿主只收 Cindy Guide 列出的字段。
所以定义分开写、规则证据分开存（各自的 `fixtures/`），不共用。

| 图中模块 | 源码 |
|---|---|
| 直连定义 | `capabilities/image.seedream-5-pro/` |
| 宿主通道定义 | `capabilities/image.seedream-5-pro.cindy-media/` |
| 已归档的网关版定义 | `archive/image.seedream-5-pro.cindy-gateway/`（早期验证用，不再维护） |
| http driver | `src/drivers/http.ts`、`src/http.ts` |
| cindy-media driver | `src/drivers/cindy-media.ts`（宿主错误码分类：`classifyHostError`） |
| 第三方 driver 命名与替换 | `src/executor.ts`（`ExecutorOptions.drivers`，名字须为 `x-*`） |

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
  unknown --> succeeded: resolve 确认成功
  unknown --> failed: resolve 确认没执行
  unknown --> running: resolve 接上远端任务
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```

- `unknown` 是唯一需要人或外部系统介入的状态：请求可能已被上游接单并计费，SDK **绝不自动重发**，只能经 `resolve()` 给出结论并留下审计记录（`task.resolution`）。
- 同步请求在途时状态仍是 `pending`；用 `submitting`（已发出、在等上游）和 `startedAt` 区分“排队中”和“等上游”。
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

  subgraph build["插件构建期（Node）"]
    direction TB
    b1["能力定义"] --> b2["预编译校验器 .cjs"]
    b2 --> b3["esbuild → main.js"]
    b1 --> b4["说明卡 → ghost.json 工具参数"]
  end

  subgraph sandbox["Cindy 插件沙箱 · 入口 /core"]
    direction TB
    s1["禁止 eval · 只有全局 cindy"]
    s2["MemoryStore"]
    s3["precompiledEngine"]
    s4["cindy-media driver"]
  end

  n4 --> b2
  b3 --> sandbox
```

`@miragari/async-exec/core` 不依赖 Node，`npm run check:portable` 会以浏览器平台打包来保证这一点。
沙箱里用不了 Ajv 运行时编译，所以校验代码在构建期生成；预编译与运行时用同一套 Ajv 选项，结果和报错一致（`test/cindy-media.test.ts` 保证）。

| 图中模块 | 源码 |
|---|---|
| 命令行 | `src/cli.ts`（`async-exec`：new / validate / dry-run / describe / build / skill），入口 `src/bin.ts`；说明见 [skill](../skills/async-exec-capability/SKILL.md) |
| Node 入口 | `src/index.ts`（= `src/core.ts` + 文件加载、预编译生成）；存储 `src/sqlite.ts`（`/sqlite`）、`src/pg.ts`（`/pg`）；测试工具 `src/testing.ts`（`/testing`）。仓库内部用的实现细节在 `src/internal.ts`（不发布） |
| 可移植入口 | `src/core.ts`；检查脚本 `scripts/check-portable.ts` |
| 插件构建 | `apps/cindy-plugin/scripts/build.ts`（清单定义 `apps/cindy-plugin/src/manifest.ts`） |
| 插件运行 | 沙箱入口 `apps/cindy-plugin/src/main.ts`、工具逻辑 `apps/cindy-plugin/src/app.ts`；打包产物测试 `apps/cindy-plugin/test/run-bundle.mjs` |

## 维护约定

- 图用 Mermaid 写在本文件里，GitHub 和多数编辑器可直接渲染；改图只改这里，不另存图片。
- 以下改动需要同步更新对应的图和源码表：新增或删除 driver、Store 实现、任务状态或状态转移、提交结果类型、入口（`core` / `index`）导出范围、插件应用的构建步骤。
- 新增能力**不需要**改图，除非它引入了新的执行通道；能力本身的说明在各自的 `CAPABILITY.md`。
- 每张图保持在一屏内可读；装不下就拆成新的一节，不要把字缩小。
