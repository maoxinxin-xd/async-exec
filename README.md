# async-exec

[![npm](https://img.shields.io/npm/v/@miragari/async-exec.svg)](https://www.npmjs.com/package/@miragari/async-exec)
[![license](https://img.shields.io/npm/l/@miragari/async-exec.svg)](https://github.com/maoxinxin-xd/async-exec/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/@miragari/async-exec.svg)](https://nodejs.org)

**Schema 驱动的统一异步执行器。** 用一份 JSON Schema 描述一个 API 能力；调用方传参后**立刻拿到 taskId**，
不管上游是同步接口还是“提交 + 轮询”的异步接口，都由执行器在后台推进到终态，随时可查、可等、可取消。

[English](https://github.com/maoxinxin-xd/async-exec/blob/main/README.en.md)

```ts
const { taskId } = await executor.submit("report.export", { report_id: "sales-2026-11" }); // 立即返回
const task = await executor.wait(taskId);                                                  // succeeded / failed / unknown …
```

## 它解决什么

接入长耗时、异步、按次计费的 API（报表导出、转码、批处理、支付对账、AI 生成……）时，每个调用方都在重复写同一套东西：参数校验、提交、轮询、超时、重试、去重、
进程重启后的恢复，以及“请求发出去了但不知道成没成功”时该怎么办。async-exec 把这些收进一个嵌入式的 TypeScript 库：

- **能力用数据描述**：入参 / 出参是 JSON Schema，请求是模板，完成方式是 `sync` 或 `poll`。定义可以写成 JSON、YAML 或 TS。
- **统一的任务模型**：所有能力都变成同样的异步任务，状态只有六种，错误都带“下一步该做什么”。
- **不重复扣费**：结果不明的请求**绝不自动重发**，进入 `unknown` 等待对账；`clientRequestId` 让重复提交收敛到同一个任务。

## 特性

- 提交即返回 UUID v7 taskId；后台执行、持久化、崩溃恢复
- 入参严格校验（未声明的字段一律拒绝）、缺省值补全、场景（一个能力多种用法，各自扁平的 Schema）
- 只有“引用”的模板微语言：`{{input.x}}`、`{{secret.KEY}}`、`{{config.BASE_URL}}`、`{{remoteId}}`，注册时静态检查
- 重试只发生在“确定没发出去”或接口声明幂等时；429 按 `Retry-After` 退避
- 错误分类 + 能力自带的错误目录（给人和 Agent 的提示），`nextAction` 告诉调用方下一步
- 对账：`resolve()` 给 `unknown` 任务一个有审计记录的结论
- 存储可换：SQLite（默认）、PostgreSQL、内存；附带一致性测试，自己实现也能验证
- 执行方式可换：内置 `http`；其他方式（宿主通道、gRPC、CLI…）按 `Driver` 接口做成独立的包接入
- 可移植核心：可在浏览器 / 插件沙箱里运行，支持禁止 `eval` 的环境（构建期预编译校验器）
- 对 AI / Agent 友好：`describe()` 直接给出可作为工具参数的扁平 Schema、示例、规则与错误目录

## 安装

```bash
npm install @miragari/async-exec better-sqlite3   # 用 SQLite 持久化（最常见）
npm install @miragari/async-exec pg               # 用 PostgreSQL
npm install @miragari/async-exec                  # 浏览器 / 插件沙箱 / 只用内存存储
```

### GitHub 快速通道

```bash
pnpm add "@miragari/async-exec@github:maoxinxin-xd/async-exec#dist"
```

每次推送到 `main` 后，GitHub Actions 会跑完发布前检查，把编译好的包推到 [`dist`](https://github.com/maoxinxin-xd/async-exec/tree/dist)。检查失败时保留上次成功的构建。依赖仍按上方说明安装。锁文件会固定构建提交，如需升级请显式更新依赖并提交锁文件。包内 `package.json` 的 `gitHead` 标明源码提交。npm 正式版独立发布。

需要 Node.js ≥ 20，仅提供 ESM。`better-sqlite3` 和 `pg` 都是按需安装的可选依赖。

## 快速开始

下面接入一个“提交 + 轮询”的异步接口：

```ts
import { createExecutor, defineCapability, envSecrets } from "@miragari/async-exec";
import { SqliteStore } from "@miragari/async-exec/sqlite";

const exportReport = defineCapability({
  id: "report.export",
  input: {
    type: "object",
    required: ["report_id"],
    properties: {
      report_id: { type: "string", minLength: 1 },
      format: { enum: ["xlsx", "pdf"], default: "xlsx" }, // 缺省值会自动补上
    },
  },
  output: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
  secrets: { EXAMPLE_KEY: { description: "example.com 的 API Key" } },
  execution: {
    driver: "http",
    submit: {
      method: "POST",
      url: "https://api.example.com/v1/exports",
      headers: { Authorization: "Bearer {{secret.EXAMPLE_KEY}}" },
      body: "{{input}}",
    },
    poll: {
      method: "GET",
      url: "https://api.example.com/v1/exports/{{remoteId}}",
      headers: { Authorization: "Bearer {{secret.EXAMPLE_KEY}}" },
      intervalMs: 2000,
    },
  },
  completion: {
    mode: "poll",
    remoteId: "$.id",
    status: { path: "$.state", map: { queued: "running", running: "running", done: "succeeded", error: "failed" } },
    result: "$.output",
    error: "$.message",
  },
  policy: { idempotent: false, deadlineMs: 600_000, concurrency: 4 },
});

const executor = await createExecutor(
  { store: new SqliteStore("./tasks.db"), secrets: envSecrets() }, // 密钥从环境变量 EXAMPLE_KEY 读取
  [exportReport],
);

const { taskId } = await executor.submit("report.export", { report_id: "sales-2026-11" });
const task = await executor.wait(taskId, { timeoutMs: 60_000 });

if (task?.status === "succeeded") console.log(task.result);           // { url: "…" }
else if (task?.error) console.log(task.error.code, task.error.nextAction, task.error.hint);
```

上游是同步接口时，去掉 `poll`，把 `completion` 写成 `{ mode: "sync", result: "$" }` 即可——调用方的用法不变。

## 核心概念

### 能力（Capability）与场景

一个能力 = 入参 Schema + 出参 Schema + 执行方式 + 完成方式 + 策略。能力定义是**开发者维护的纯数据**：
结果要哪些字段、计费怎么标注（`x-billing` 等 `x-*` 字段原样保留）、规则说明与错误提示都由你决定，SDK 只守住执行与校验的边界。

一个能力常有几种用法（例如“导出表格 / 导出 PDF”，或图片接口的“生图 / 图层拆分”），各自的必填、可选、禁用字段不同。
SDK 不用 `allOf / if / then`，而是给每种用法一份**扁平 Schema**（场景），调用时写成 `能力id#场景`：

```ts
await executor.submit("report.export#pdf", { report_id: "sales-2026-11", page_size: "A4" });
```

### 任务生命周期

```
pending ──► running ──► succeeded
   │           ├──────► failed
   │           └──────► cancelled
   ├──────────────────► succeeded / failed / cancelled   （同步接口、校验失败、取消）
   └──────────────────► unknown ──resolve()──► succeeded / failed / running
```

| 状态 | 含义 |
|---|---|
| `pending` | 排队中，或同步请求已发出、在等上游（`task.submitting === true`） |
| `running` | 上游已接单，正在轮询 |
| `succeeded` / `failed` / `cancelled` | 终态 |
| `unknown` | **请求可能已被上游接受，但结果不明**（超时、非幂等接口的 5xx、进程在请求途中退出）。绝不自动重发 |

### 错误

每个失败任务都有 `task.error`：

| 字段 | 说明 |
|---|---|
| `code` | `VALIDATION` `CONFIG` `AUTH` `RATE_LIMIT` `UPSTREAM_REJECTED` `UPSTREAM_ERROR` `REMOTE_TASK_FAILED` `RESULT_INVALID` `NETWORK` `TIMEOUT` `OUTCOME_UNKNOWN` … |
| `nextAction` | `fix_input` / `retry` / `wait` / `ask_user` / `abort`：调用方（人或 Agent）下一步该做什么 |
| `hint` / `rule` | 来自能力错误目录的说明（只做注释，不改变错误码与重试行为） |
| `acceptedByUpstream` | `true` / `false` / `"unknown"`：上游是否可能已经接单（关系到是否扣费） |

参数不合法时也会返回 taskId，任务直接是 `failed / VALIDATION`，不会发出任何请求。

### 对账：`resolve()`

`unknown` 任务需要人或外部系统到上游核对后给出结论，并留下审计记录：

```ts
await executor.resolve(taskId, { outcome: "succeeded", result: { url: "…" }, by: "ops", note: "控制台确认已出图" });
await executor.resolve(taskId, { outcome: "failed", note: "上游无此请求，可安全重提" });
await executor.resolve(taskId, { outcome: "track", remoteId: "job_123" }); // 接上远端任务，继续轮询
```

`unknown` 任务在对账之前不会被过期清理。

## 存储

| 存储 | 入口 | 持久化 | 适用 |
|---|---|---|---|
| `SqliteStore` | `@miragari/async-exec/sqlite` | 文件（WAL） | 默认；单机服务、桌面应用 |
| `PgStore` | `@miragari/async-exec/pg` | PostgreSQL | 已有 PG，或需要和业务数据放在一起 |
| `IndexedDBStore` | `@miragari/async-exec/indexeddb` | IndexedDB | 浏览器页面与 Worker |
| `MemoryStore` | `@miragari/async-exec` | 否 | 测试、插件沙箱 |

```ts
import pg from "pg";
import { PgStore } from "@miragari/async-exec/pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = await PgStore.open({ pool }); // 缺省表 public.async_exec_tasks，不存在则自动创建
```

**只支持单实例**：一个存储同一时间只能由一个执行器使用（打开即独占，被占用时抛 `StoreInUseError`）。
多个进程 / 多台机器共享同一个库做横向扩展目前不支持。自己实现存储（MySQL、Redis…）时，用
`@miragari/async-exec/testing` 的 `runStoreConformance()` 验证。详见 [存储文档](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/STORES.md)。

## 执行方式（Driver）

`execution.driver` 决定请求怎么发出去：

- `http`（缺省）：直接发 HTTP 请求，支持 `sync` / `poll`、取消、幂等键头
- 其他方式：实现 `Driver` 接口，名字以 `x-` 开头，做成独立的包，经 `createExecutor({ drivers: [myDriver] })` 注册；命令行用 `--driver <包名>` 加载。
  例：[async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) 提供 `x-cindy-media`（在 Cindy 插件里经宿主的媒体通道调用模型）

driver 只负责“发出去、拿回来、归类”，任务状态机、重试、对账、错误注释都由 SDK 统一处理。

## 在浏览器 / 插件沙箱中使用

```ts
import { createExecutor, setValidatorEngine, precompiledEngine } from "@miragari/async-exec/core";
import { IndexedDBStore } from "@miragari/async-exec/indexeddb";
import { validators } from "./validators.generated.cjs"; // 构建期用 generateStandaloneValidators() 生成

setValidatorEngine(precompiledEngine(validators)); // 禁止 eval 的环境（CSP）需要；否则可省略
const store = await IndexedDBStore.open("my-app-tasks"); // 页面和 Worker 都可以；库名专供它使用
const executor = await createExecutor({ store }, [capability]);

// 退出时
executor.stop();
await store.close();
```

刷新或关页后用同一个库名重开，`running` 的任务自动继续轮询；提交途中关页的任务进入 `unknown`，不会重发。没有 IndexedDB 的沙箱改用 `new MemoryStore()`，任务随页面结束而丢失。

生成的校验器会引用 Ajv 的运行时小模块，打包它的项目请把 `ajv`（^8）加为直接依赖。`/core` 入口不依赖任何 Node 模块。[async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) 里的 Cindy 插件是完整的实际例子。

### 密钥只在内存里：重开后等用户补上

密钥不落库，重开后往往还没有。设置 `onCredentialFailure: "wait"`，轮询缺密钥的任务会保持 `running` 并暂停，不发请求，也不占并发槽位：

```ts
const keys = new Map<string, string>(); // 账号 → 密钥，只在内存里
const executor = await createExecutor({
  store,
  secrets: (_name, ctx) => keys.get(ctx?.scope?.account ?? ""), // 没有就返回 undefined，不要抛错
  onCredentialFailure: "wait",
}, [capability]);

const { items } = await executor.list({ status: "running" });
const waiting = items.filter((t) => t.waitingForCredentials); // { reason, secret?, message }，提示用户补密钥

keys.set("work", userInput);
await executor.resumeWaiting({ scope: { account: "work" } }); // 沿用原 taskId 继续轮询，绝不重新提交
```

上游以 401/403 拒绝轮询时同样暂停（`reason: "auth_rejected"`），不会自动重试；每调用一次 `resumeWaiting()` 再试一次。暂停和页面关闭的时间不计入 `deadlineMs`。提交阶段缺密钥仍直接失败，因为请求没有发出。

## 给 AI / Agent 用

```ts
const card = executor.describe("report.export");
// card.inputSchema：扁平、严格的 JSON Schema，可直接作为 LLM 工具参数
// card.example / card.rules / card.errors / card.verified：示例、规则（谁保证、证据）、错误目录、验证状态
```

失败时 `error.nextAction` 和 `error.hint` 让 Agent 知道是改参数、等待、重试还是去问人；`unknown` 明确告诉它“不要重新提交”。

## 命令行与 Agent skill

包里自带命令行工具 `async-exec`，维护能力定义时用（都不发网络请求、不读取真实密钥）：

```bash
npx async-exec new report.export             # 新建能力目录（模板本身就能通过校验；异步接口加 --mode poll）
npx async-exec validate                      # 校验 ./capabilities 下所有能力：拼写、模板、场景、示例、证据路径…
npx async-exec dry-run capabilities/report.export --input '{"text":"测试"}'   # 看实际会发出的请求，不发送
npx async-exec describe capabilities/report.export   # Agent 看到的说明卡
npx async-exec build --check                 # 生成物（CAPABILITY.md 等）是否过期，适合放进 CI
```

能力用了第三方 driver 时，各命令加 `--driver <包名>`（如 `--driver @miragari/async-exec-cindy`）。

还带了一个给 Agent 用的 skill，教它怎么新增和维护能力：每个字段的含义、什么时候拆场景、怎么在不花钱不泄密的前提下验证上游、提交前检查什么。
装到项目里（Claude Code 会自动发现 `.claude/skills`；其他 Agent 用 `--to` 指定目录）：

```bash
npx async-exec skill install                 # → .claude/skills/async-exec-capability/
```

内容见 [skills/async-exec-capability](https://github.com/maoxinxin-xd/async-exec/tree/main/skills/async-exec-capability)。

## API 速览

| 方法 | 说明 |
|---|---|
| `createExecutor(options, capabilities)` | 创建、注册并启动（含崩溃恢复） |
| `executor.register(def)` | 注册能力，返回静态检查报告（警告、用到的密钥与配置） |
| `executor.submit(address, params, { clientRequestId })` | 提交，立即返回 `{ taskId }` |
| `executor.get(taskId)` / `executor.list(filter)` | 查询 |
| `executor.wait(taskId, { timeoutMs })` | 等到终态或超时 |
| `executor.cancel(taskId)` | 取消（能力定义了 cancel 时会通知上游） |
| `executor.resolve(taskId, input)` | 给 `unknown` 任务对账 |
| `executor.resumeWaiting({ taskIds, scope })` | 补齐凭证后，恢复因缺凭证暂停轮询的任务，返回已恢复的 taskId |
| `executor.describe(address)` / `executor.listCapabilities()` | 能力说明卡 |
| `executor.verifySecrets()` | 检查声明的密钥是否齐全（只报名字，不返回值） |
| `executor.on("update", fn)` | 任务状态变化 |
| `executor.stop()` | 停止后台工作（不改任务状态，下次启动按崩溃恢复处理） |

常用 `createExecutor` 选项：`store`（必填）、`secrets`、`onCredentialFailure`、`config`、`defaults`、`drivers`、`fetch`、`maxConcurrency`、`retentionMs`、`logger`。

### 入口

| 入口 | 内容 |
|---|---|
| `@miragari/async-exec` | Node 主入口：核心 API + 从文件加载能力（`registerDir` / `loadCapability`）+ 预编译校验器生成 |
| `@miragari/async-exec/core` | 可移植核心（浏览器、插件沙箱） |
| `@miragari/async-exec/sqlite` | `SqliteStore`（需要 `better-sqlite3`） |
| `@miragari/async-exec/pg` | `PgStore`（需要 `pg` 或兼容的连接池） |
| `@miragari/async-exec/indexeddb` | `IndexedDBStore`（浏览器页面与 Worker） |
| `@miragari/async-exec/testing` | Store 一致性测试（Node，基于 `node:test`） |
| `@miragari/async-exec/capability.schema.json` | 能力定义的元 Schema（编辑器补全用） |

## 文档

- [能力定义规范](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/SCHEMA.md)：字段、规则、错误目录、密钥、driver、对账
- [场景](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/SCENARIOS.md) · [模板语言](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/TEMPLATE.md) · [存储](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/STORES.md) · [架构](https://github.com/maoxinxin-xd/async-exec/blob/main/docs/ARCHITECTURE.md)
- [更新日志](https://github.com/maoxinxin-xd/async-exec/blob/main/CHANGELOG.md)

## 相关仓库

SDK 本身不包含任何领域的能力定义。按应用方向分开维护、各自发版：

| 仓库 | npm 包 | 内容 |
|---|---|---|
| [aigc-capabilities](https://github.com/maoxinxin-xd/aigc-capabilities) | `@miragari/aigc-capabilities` | AIGC 方向的能力定义：直连各家官方接口（火山方舟 Seedream、Seedance……），附规则、错误目录与验证记录 |
| [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) | `@miragari/async-exec-cindy` | Cindy 插件宿主的 driver `x-cindy-media`、经该通道的能力定义，以及基于它的 Cindy 插件 |

## 边界

- **单实例**：见上文“存储”。
- 完成方式只有 `sync` / `poll`；webhook 回调暂不支持。
- 代码钩子（结果钩子 / 校验钩子）只作为最后手段，不可移植、不进 JSON 定义。
- 0.x 阶段：公开 API 可能在次版本号变化，变化会写在更新日志里。

## 安全

- 密钥只通过 `SecretProvider`（如 `envSecrets()`）在发请求时取用，**不落库**；响应、调试快照与结果里出现的密钥明文会被打码。
- 不要把密钥写进能力定义、测试或配置文件；能力里只声明密钥的名字和说明。

## 开发

```bash
npm test                 # 单元与集成测试（本地 mock 上游）
npm run test:pg          # 在临时 PostgreSQL 上测 PgStore（需要本机装有 PostgreSQL）
npm run test:browser     # 在真实 Chrome 里测 IndexedDBStore（需要本机装有 Chrome）
npm run check:portable   # 可移植核心不得引入 Node 专属模块
npm run schema:check     # 元 Schema 与 src/meta-schema.ts 是否一致
npm run cli -- --help    # 在仓库里运行命令行工具
npm run build
```

仓库结构：`src/` SDK 本体 · `skills/` Agent skill · `docs/` 文档 · `schema/` 元 Schema · `test/` 测试（`test/fixtures/` 里是中性的样例能力和样例第三方 driver）。
在本仓库工作的 Agent 先看 [AGENTS.md](https://github.com/maoxinxin-xd/async-exec/blob/main/AGENTS.md)。

## 许可证

[MIT](https://github.com/maoxinxin-xd/async-exec/blob/main/LICENSE) © maoxinxin-xd
