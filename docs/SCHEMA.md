# 能力定义的标准结构

能力定义（capability）是**开发者维护的纯数据**：一份 `capability.json`（或 `.yaml`）。SDK 负责把边界守清楚，
边界之内的业务语义——结果里要什么字段、计费怎么算、错误怎么解释——由开发者自己决定。

## 两条原则

1. **SDK 只维护最核心的东西，并把边界守死。** 核心有明确的、被测试守护的语义；其余一律不替开发者做主。
2. **开发者要的东西，有逃生口，但逃生口也有边界。** 优先级：`x-` 自定义字段 → 声明式映射 → 代码钩子（最后手段，不可移植、必须写文字说明）。

### 边界

| SDK 守（有固定语义，不可被定义改写） | 开发者定（SDK 只保留或执行，不解释） |
|---|---|
| 任务生命周期、状态机、持久化、崩溃恢复；**`unknown` 只能由人/外部核对后才能有结论** | 能力有哪些场景、每个场景的字段与约束 |
| 请求执行：模板、超时、重试、幂等、`unknown` 绝不重发 | 请求怎么拼（模板）、响应怎么取（路径/映射） |
| 入参严格校验（未知字段一律拒绝）、内置检查 | **任务结果里要什么字段**（`completion.result` 映射，或结果钩子） |
| **错误分类**（`code`、任务状态、`acceptedByUpstream`） | **错误怎么向人/agent 解释**（错误目录的 `hint`、`nextAction`） |
| 密钥与配置的隔离、脱敏、不落库；密钥必须先声明 | **计费怎么算、怎么标注**（`x-billing`，或结果钩子里写逻辑） |
| 注册时的静态检查（语法、引用、路径、规则指向的字段是否真实存在） | 规则文字、验证证据、标签、负责人等（`rules`、`verified`、`x-*`） |

一个具体例子——**错误目录只注释，不改行为**：它可以给一个 400 加上"换一张图再试"的 `hint` 和 `nextAction: retry`，
但不能改错误码、不能改任务状态、不能让 SDK 多重试一次。对"结果不明"（`OUTCOME_UNKNOWN`）它甚至只允许加 `hint`：
不能把它标成可重试，防止重复计费。这条线在测试里被守死。

## 目录布局

一个能力一个目录，把定义、证据和说明放在一起：

```
capabilities/
  report.export/
    capability.ts          # 写作辅助（TS，可复用常量；默认导出定义）。可选
    capability.json        # 权威定义（纯数据）——由 capability.ts 生成，或直接手写
    CAPABILITY.md          # 由定义生成的说明文档（场景、字段、规则、错误目录、验证状态）
    README.md              # 手写的叙述：背景、已知的坑
    fixtures/              # 真实响应固件（已脱敏），既是测试数据也是规则的证据
```

- `async-exec build [目录]`：从 `capability.ts` 生成 `capability.json`，并为每个能力生成 `CAPABILITY.md`。
- `async-exec build --check`：只检查，有漂移就退出 1。放进 CI 或测试，**改了 TS 没重新生成就会红**。
- 元 Schema（`schema/capability.schema.json`）随 SDK 发布，由本仓库的 `npm run schema:build` 从 `src/meta-schema.ts` 生成。
- 能力目录是使用方自己的仓库：SDK 不内置任何领域的能力。现成的例子见 [aigc-capabilities](https://github.com/maoxinxin-xd/aigc-capabilities)（AIGC 各家直连）。
- 直接手写 `capability.json` / `.yaml` 也完全可以（不需要 TS）：`registerFile(executor, path)` / `registerDir(executor, "capabilities")`（Node 入口）。
- 代码钩子**只能**在 TS 里：JSON/YAML 里出现 `hooks` 会被加载器直接拒绝。

## 顶层字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `$schema` | | 元 Schema 地址，编辑器据此补全与校验；SDK 忽略其值 |
| `schemaVersion` | | 定义格式版本，目前只有 `1` |
| `id` | ✅ | 能力 id，`[A-Za-z0-9][A-Za-z0-9._:-]*` |
| `version` | | 内容变了就升版本；在途任务用提交时的快照 |
| `status` | | `stable` / `experimental` / `deprecated` |
| `tags` | | 小写短标签 |
| `description` | | 能力说明 |
| `config` | | 部署期配置声明（非密钥），见 [TEMPLATE.md](TEMPLATE.md) |
| `secrets` | | 密钥声明（只有名字与说明，值永远不在定义里），见下 |
| `input` | ✅ | 各场景**共享**的入参字段（扁平 JSON Schema，根为 `type: object`） |
| `scenarios` | | 每种用法一份扁平 Schema，见 [SCENARIOS.md](SCENARIOS.md) |
| `intentMap` | | 意图（如 `tier=best`）→ 原生参数 |
| `rules` | | 文字规则，带范围、谁保证、验证日期、证据（见下） |
| `errors` | | 错误目录（见下） |
| `verified` | | 验证状态与证据（见下） |
| `execution` | ✅* | 执行方式：`driver`（内置 `http`，或独立包提供的 `x-*`）+ 该 driver 的键，见下 |
| `http` | ✅* | `execution`（driver 为 http）的简写；与 `execution` **二选一** |
| `completion` | ✅ | `sync` / `poll`，路径提取与结果映射（见下） |
| `output` | | 任务结果的 JSON Schema（校验的是整形之后的结果） |
| `policy` | | 超时、重试、幂等、并发 |
| `x-*` | | 开发者自由使用，SDK 原样保留、不解释 |

\* `execution` 与 `http` 必须有且只有一个。

**未知键一律报错**（连同 "did you mean"），所以拼写错误在注册时就会被发现。`x-` 开头的键只在定义顶层、场景、规则、错误条目这几层允许。

## 规则 `rules`

```jsonc
"rules": [
  "写成字符串是最简形式（等同 enforcedBy: none）",
  {
    "text": "图层拆分的 size 只能用档位 1K / 1.5K / 2K。",
    "scenarios": ["layers"],            // 适用的场景（缺省 = 全部）
    "fields": ["size"],                 // 涉及的入参字段——必须是真实存在的字段
    "enforcedBy": "sdk",                // sdk | gateway | upstream | none
    "verified": "2026-12-01",
    "evidence": ["test/report-export.test.ts"]
  }
]
```

- **`enforcedBy`** 告诉读者（人或 agent）谁来保证这条规则：`sdk` = 提交时本 SDK 会拦下；`gateway` / `upstream` = 只有网关/上游才会拦（**可能已经计费**）；`none` = 仅说明。
- **`fields` 必须指向真实字段**：改名或删除字段后，指向它的规则在注册时就报错，规则不会悄悄过期。
- **`evidence`** 是仓库内相对路径（或 http(s) 链接）。`checkEvidence(def, root)` 可以验证它们真实存在；仓库测试对每个能力都做了这个检查。
- 说明卡里 `rules` 按场景过滤，字符串写法已规范成对象。

## 错误目录 `errors`

```jsonc
"errors": [
  {
    "id": "layers-image-not-processable",
    "match": { "status": 400, "contains": "could not be processed for layer decomposition" },
    "scenarios": ["layers"],
    "hint": "上游偶发无法处理这张图，没有计费。换一张图，或稍后再试一次。",
    "nextAction": "retry",              // fix_input | retry | wait | ask_user | abort
    "retryable": true                   // 建议性：重新提交一个新任务是否有意义
  }
]
```

- **匹配条件**（写了的全部满足才命中）：`status`（单个或列表）、`contains`（响应体，不区分大小写）、`regex`、`json: { path, equals }`。必须至少有一个条件——空的 match 会吞掉所有错误，注册时拒绝。
- **按声明顺序，第一个命中的生效**——具体的写前面，通用的写后面。
- 命中后任务的 `error` 多出 `hint`、`rule`（条目 id），并可覆盖 `nextAction` / `retryable`。
- **不改行为**：不改 `code`、任务状态、`acceptedByUpstream`，不影响重试。`OUTCOME_UNKNOWN` 只接受 `hint`，不接受改成可重试。
- 匹配用的是**脱敏后**的响应体，响应里回显的密钥不会被拿来匹配，也不会进 `hint`。
- **每个错误都有默认 `nextAction`**，不写目录也有：`VALIDATION→fix_input`、`RATE_LIMIT→wait`、`UPSTREAM_ERROR/NETWORK/TIMEOUT→retry`、`CONFIG/AUTH/OUTCOME_UNKNOWN/REMOTE_TASK_FAILED→ask_user`、其余 `abort`。agent 不用猜下一步。

## 验证状态 `verified`

```jsonc
"verified": { "date": "2026-12-01", "notes": "三个场景均用真实调用验证通过", "evidence": ["capabilities/…/fixtures/layers.json", "test/….test.ts"] }
```

## 结果由开发者决定

`output` 校验的是**任务结果**（`task.result`），而结果由开发者决定。三档，能用前一档就别用后一档：

1. **整个响应体**（缺省）。
2. **路径**：`"result": "$.data"`。
3. **声明式映射**：`"result": { "images": "$.data", "tokens": "$.usage.total_tokens", "provider": { "const": "volc" } }`。键是结果里的字段名，值是路径或 `{ "const": … }`；路径不存在的字段被省略；全部不存在则 `RESULT_INVALID`。
4. **结果钩子**（TS 里的最后手段，不可移植）：自己写逻辑，例如自定义计费。

```ts
hooks: {
  result: {
    description: "把用量折算成费用写进结果里，供对账用",   // 必填，≥10 字
    run(result, { body, input, scenario, taskId }) { return { ...result, cost: result.usage.total_tokens * 0.00001 }; },
  },
}
```

钩子在提取/映射**之后**、`materializeOutput` 和 `output` 校验**之前**运行；返回值就是最终结果；返回 `undefined` 或抛异常 → `failed/RESULT_INVALID`。
有钩子的能力注册报告 `portable: false`，并给出警告；说明卡里同样标记；不会被导出到 JSON。

## 计费等业务字段：用 `x-*`

SDK 不定义"计费"。你想标注什么就写什么，SDK 原样保留、不解释，并在说明卡的 `extensions` 里透出（场景级覆盖能力级同名键）：

```jsonc
"x-billing": { "paid": true, "unit": "image", "notes": ["普通生图：output_tokens = Σ(宽×高)/256"] }
```

要在结果里带上算好的费用，用结果钩子；要在运行时做预算/确认，读说明卡的 `extensions`，那是调用方的事。

## 执行方式 `execution` 与 `driver`

`execution.driver` 决定这份能力**怎么执行**；其余键由该 driver 自己定义和校验。SDK **只内置 `http`**：

| driver | 用途 | 完成方式 | 定义里的键 |
|---|---|---|---|
| `http`（缺省） | 直接发 HTTP 请求 | sync / poll | `submit` / `poll` / `cancel` 请求模板 |
| `x-…` | 其他执行方式（宿主通道、gRPC、CLI、MCP…），由**独立的包**提供 | 由 driver 决定 | 由 driver 定义 |

```jsonc
"execution": {
  "driver": "http",
  "submit": { "method": "POST", "url": "{{config.BASE_URL}}/v1/x", "headers": { "Authorization": "Bearer {{secret.API_KEY}}" }, "body": "{{input}}" },
  "poll":   { … },               // 仅轮询模式
  "cancel": { … }                // 可选
}
```

`http` 是 `execution`（driver 为 http）的简写，两者行为完全一致，二选一：新能力推荐写 `execution`。
报错里的位置跟着作者写的键走（`execution.submit.url` 或 `http.submit.url`）。

**同源也写两份**：同一个上游经两种执行方式调用（如直连 HTTP 与经某个宿主通道），契约也各自独立维护——
字段白名单、规则证据、错误目录都以那条通道自己的文档和实测为准，不共用定义。

### 接入新的执行方式：`Driver` 接口

```ts
interface Driver {
  name: string;                                   // 第三方必须以 x- 开头，如 x-grpc
  validate(exec, { label, mode }): string[];       // 注册时校验 execution 的形状，返回问题列表
  templates(exec, label): DriverTemplate[];        // 交给模板静态检查的模板（含位置与阶段）
  supportsCancel(exec): boolean;
  pollTiming(exec): PollTiming;
  submit(exec, ctx): Promise<SubmitResult>;        // accepted / rejected / ambiguous / fatal / aborted
  poll(exec, ctx): Promise<PollResult>;            // reply / transient / fatal / aborted
  cancel(exec, ctx): Promise<boolean>;
}
createExecutor({ store, drivers: [myDriver] }, caps);
```

driver 只负责“发出去、拿回来、归类”：任务状态机、重试与幂等、`unknown` 不重发、结果提取与校验、错误目录注释都仍由 SDK 统一处理。
`ctx` 里有模板上下文 `template`（用公开的 `renderTemplate(value, ctx.template)` 渲染，语义与 http 完全一致）、`signal`、`timeoutMs`、`redact()`；网关类 driver 可直接复用 `classifySubmitStatus` /
`classifyPollStatus` 得到和 http 一致的状态码分类。同名可替换内置 driver（例如测试注入）；未注册的 driver 名在注册能力时报错并列出可用项。

**把 driver 做成独立的包**（约定）：

- 包名随意，driver 名以 `x-` 开头；只依赖 `@miragari/async-exec` 的公开 API（`Driver` 类型、`renderTemplate`、`classifySubmitStatus` 等），把它声明为 peerDependency。
- **默认导出一个无参工厂**（返回 `Driver`），这样命令行可以直接加载它：
  `async-exec validate capabilities --driver <包名或文件>`（`dry-run` / `describe` / `build` 同样支持 `--driver`，可重复）。
  `dry-run` 不调用第三方 driver 的 `submit`，只显示渲染后的 `execution.submit`。
- 例子：[async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy)（`x-cindy-media`：在 Cindy 插件里经宿主的媒体通道调用模型）。

### 在受限沙箱里运行（浏览器、插件宿主、禁止 eval 的环境）

`@miragari/async-exec/core` 是不依赖 Node 的可移植入口（`npm run check:portable` 会以浏览器平台打包验证）：没有 SQLite 与文件加载，
用 `MemoryStore` 存任务。沙箱若禁止 `eval`（CSP 无 `unsafe-eval`），Ajv 无法运行时编译，改用构建期预编译的校验器：

```ts
// 构建期（Node）
import { generateStandaloneValidators } from "@miragari/async-exec";
const { code } = generateStandaloneValidators([myCapability]);   // 写成一个 CJS 模块，随插件打包
// 运行期（沙箱）
import { setValidatorEngine, precompiledEngine } from "@miragari/async-exec/core";
setValidatorEngine(precompiledEngine(validators));
```

预编译与运行时用同一套 Ajv 选项，校验结果和报错完全一致（有测试保证）；能力定义变了要重新生成，缺项时会明确报错。
生成的代码会 `require` Ajv 的少量运行时模块（如 `ajv/dist/runtime/ucs2length`），所以**打包它的项目要把 `ajv`（^8）列为自己的依赖**——
别指望经 `@miragari/async-exec` 间接装上（pnpm 等严格布局、或用 `npm link` / `file:` 联调时都解析不到）。
完整实现见 [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy) 里的 Cindy 插件应用。

## 密钥 `secrets`

```jsonc
"secrets": { "API_KEY": { "description": "示例服务的 API Key，在控制台创建", "required": true } }
```

- 与 `config` 对称：**用 `{{secret.NAME}}` 引用的密钥必须先声明**，否则注册时拒绝；声明了没用到只给警告。`required` 缺省 true，`false` 表示可选（引用写 `{{secret.X?}}`）。
- 定义里只有名字和说明，**值永远不在定义里**，只在发请求时从 `SecretProvider` 取，不落库、响应里回显会被打码。
- 缺密钥时的报错带上说明：`Secret "API_KEY" is not available (示例服务的 API Key，在控制台创建); provide it through the SecretProvider`。
- **`await executor.verifySecrets()`** 适合启动时调用：检查所有已注册能力声明的必填密钥是否都能提供，返回 `{ ok, missing: [{ capabilityId, secret, description }] }`。
  **只报名字，从不返回值**；空字符串视为缺失，可选密钥不检查。

## 结果不明的任务：对账 `resolve()`

收费接口遇到 5xx、超时这类"请求可能已经到达上游"的情况，任务会进入 `unknown`——SDK **绝不自动重发**，因为那可能重复计费。
SDK 自己判断不了"上游到底执行没有"，所以出口只能是：**人或外部对账流程到上游核对后，告知 SDK 结论**。

```ts
const { items } = await executor.list({ status: "unknown" });          // 找出待对账的任务
await executor.resolve(taskId, { outcome: "succeeded", result: {…}, note: "在控制台找到了这张图", by: "alice" });
await executor.resolve(taskId, { outcome: "failed", note: "控制台 12:00–12:10 没有这个请求，用量没有增加", by: "bob" });
await executor.resolve(taskId, { outcome: "track", remoteId: "J-123", note: "控制台里能看到这个任务" }); // 仅轮询模式
```

| 结论 | 含义 | 结果 |
|---|---|---|
| `succeeded` | 确认已成功，并提供结果 | 结果按 `output` Schema 校验（不符 → `ResolveError`，任务不变）；任务变 `succeeded` |
| `failed` | 确认上游**没有**执行（也没计费），可以安全重新提交；**必须写 `note` 说明依据** | 任务变 `failed`，`UPSTREAM_REJECTED` / `retryable` / `nextAction: retry` |
| `track` | 确认上游有这个任务，给出 `remoteId`，接上继续轮询 | 任务回到 `running` 并重新占用并发名额，用新的 `remoteId` 轮询，deadline 重新计；重启后可从存储恢复 |

边界：

- **只能对 `unknown` 操作**，其他状态、不存在的任务、重复对账都抛 `ResolveError`（带当前状态）。
- 对账**不会向上游发任何请求**；结论与审计信息（`outcome`、`note`、`by`、时间）记在 `task.resolution`，永久保留。
- 它是程序接口，没有任何网络入口；谁能调用、要不要审批，是使用方的事。

## 校验分层（注册时）

1. **手写的结构检查**：场景、检查、配置、规则、错误目录、钩子——给出带位置、可自救的报错。
2. **元 Schema**：兜底结构与类型；未知键 = 拼写错误，带 "did you mean"。外部（其他语言实现、编辑器）用同一份 `schema/capability.schema.json`。
3. **JSON Schema 编译**：每个场景的入参 Schema、输出 Schema。
4. **静态检查**：模板引用（含密钥、配置必须已声明）、提取路径、`intentMap`、按场景的引用可得性、规则指向的字段是否真实存在。
5. **示例校验**：每个场景的 `example` 按本场景完整校验。

任何一层不通过，`register()` 抛 `CapabilityError`，并**一次报全**。

## 演进规则

- 新增能力只通过**此前报错的位置**引入（现在的 `x-` 前缀留给开发者，核心字段由 SDK 新增），不改变已有合法写法的含义。
- `schemaVersion` 为将来格式不兼容升级预留；任务保存提交时的定义快照，格式升级后旧快照仍按其提交时的语义执行。
