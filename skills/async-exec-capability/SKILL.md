---
name: async-exec-capability
description: 新增、修改或审查 async-exec（npm 包 @miragari/async-exec）的能力定义（capability.json / capability.yaml / capability.ts）时使用。包含每个字段的含义与取值、什么时候拆场景、模型版本和执行通道怎么分、rules / errors / verified 怎么写证据、如何在不花钱不泄密的前提下验证上游，以及 async-exec 命令行（new / validate / dry-run / describe / build）的用法。
---

# 维护 async-exec 能力定义

能力定义（capability）是**开发者维护的纯数据**：入参 / 出参是 JSON Schema，请求是模板，完成方式是 `sync` 或 `poll`。
SDK 负责执行、校验、重试、对账这些边界；**结果要什么字段、规则怎么写、错误怎么解释由你决定**，但每一条都要和上游的真实行为一致。

## 三条硬规则

1. **只写确认过的东西。** 上游文档没写、也没验证过的字段不要加进 `input`；不确定的行为写进 `rules` 并标 `enforcedBy: "none"`，不要假装 SDK 能保证。
2. **不花钱、不泄密。**
   - 会产生费用的真实调用，**先征得用户同意**，并说明调用次数和参数；能用不计费的探测就先用探测（见 [evidence.md](references/evidence.md)）。
   - 密钥只通过环境变量提供，**绝不写进任何文件**（定义、测试、固件、脚本、提交信息都不行）。定义里只声明密钥的名字和说明。
   - 固件（fixtures）存之前先脱敏：签名 URL、密钥、账号、邮箱、请求 id 一律替换。
3. **每条规则说清楚由谁保证。** SDK 能在提交前校验的，用 Schema / 场景 / 内置检查表达，并标 `enforcedBy: "sdk"`；只有网关或上游才拦的，标 `gateway` / `upstream` 并附证据。

## 工作流

前提：项目里装了 `@miragari/async-exec`，`npx async-exec --help` 能运行。下面的命令都**不发网络请求、不读取真实密钥**。

1. **先定身份**（[scenarios.md](references/scenarios.md)）
   - 不同模型 / 模型版本 → 不同的能力 id（`image.seedream-4-5`、`image.seedream-5-pro`）
   - 同一模型换了执行通道（直连 HTTP / 经某个宿主通道的 `x-` driver）→ 也是不同的能力 id，定义各自独立维护
   - 同一模型的不同用法，只有字段规则不同时才拆成场景
2. **新建**：`npx async-exec new <id>`（异步接口加 `--mode poll`；想用 TS 写加 `--ts`）。模板是 http 的；用第三方 driver（`x-…`，独立的包）时按该包的文档改写 `execution`，之后的 validate / dry-run / describe / build 都加 `--driver <包名>`
3. **按上游文档填写**：`input`、`execution`、`completion`、`policy`、`secrets` / `config`。每个字段的含义和取值见 [fields.md](references/fields.md)
4. **判断要不要拆场景**：能不能不写 `if/then`、用一份扁平 Schema 把规则说完整？能 → 不拆；不能 → 拆（[scenarios.md](references/scenarios.md)）
5. **校验**：`npx async-exec validate <目录>`，把 ✗ 全部修掉；⚠ 警告逐条确认；“建议”尽量补齐
6. **预演**：`npx async-exec dry-run <目录> [--scenario 名称] [--input '{…}']`，核对 URL、请求头、请求体、缺省值和固定值是否和上游文档一致
7. **验证上游并记录证据**（[evidence.md](references/evidence.md)）：先不计费的探测；需要真实调用时先问用户；响应脱敏后存进 `fixtures/`
8. **补全说明**：`rules`（带 `enforcedBy`、`verified` 日期、`evidence`）、`errors`（错误目录）、`verified`、每个场景的 `summary` / `when` / `example`
9. **生成文档**：`npx async-exec build`（生成 `CAPABILITY.md`；TS 写的定义同时生成规范化的 `capability.json`），CI 里跑 `npx async-exec build --check` 和 `npx async-exec validate`
10. **过一遍检查清单**：[checklist.md](references/checklist.md)

## 修改已有能力

- 改了定义（字段、规则、请求、结果）就**升 `version`**：同一个 id 同一个 version 内容不同，注册时会被拒绝。在途任务用的是提交时的快照，不受影响。
- 收紧规则（新增必填、删除字段、缩小取值）会让以前合法的调用失败：在说明里写清楚，必要时先把 `status` 留在 `experimental`。
- 要下线：`status: "deprecated"`，在 `description` 里写替代的能力 id；不要直接删除还有人在用的能力。
- 规则或错误目录引用的字段改名时，`validate` 会指出所有失效的引用。

## 命令速查

| 命令 | 作用 |
|---|---|
| `npx async-exec new <id> [--mode poll] [--ts]` | 新建能力目录（定义 + `fixtures/`），模板本身能通过校验 |
| `npx async-exec validate [路径…] [--config NAME=value] [--driver 包] [--skip-evidence] [--json]` | 校验：元 Schema、拼写、模板、提取路径、场景、规则、错误目录、示例、证据路径 |
| `npx async-exec dry-run <路径> [--scenario s] [--input JSON\|@文件] [--driver 包]` | 显示补全后的入参和将要发出的请求，不发送；密钥显示为 `<secret:名称>` |
| `npx async-exec describe <路径> [--scenario s]` | 输出说明卡：Agent 实际看到的扁平 Schema、示例、规则、错误目录 |
| `npx async-exec build [目录] [--check]` | 生成 `CAPABILITY.md`（TS 定义同时生成 `capability.json`）；`--check` 只检查是否过期 |

路径可以是能力目录、定义文件，或包含多个能力目录的目录（缺省 `./capabilities`）。
TS 定义（`capability.ts`）需要能执行 TypeScript 的 Node；不行时用 `npx tsx node_modules/.bin/async-exec <命令>`。

## 常见报错

| 报错（原文片段） | 原因与处理 |
|---|---|
| `unknown key "xxx" — did you mean "yyy"?` | 字段名拼错，或放错了层级。按提示改；`x-` 开头的键才是自定义字段 |
| `… refers to "x", which is not declared in the input schema` | 模板引用了 `input` 里没有的字段（没声明的字段永远不会有值）：补上字段，或改模板 |
| `… is not available in scenario "s" (that scenario has no such field)` | 这个字段只在部分场景存在：模板里写成 `{{input.x?}}`，缺失时省略该键 |
| `{{remoteId}} is only available in poll and cancel requests` | `remoteId` 要提交成功之后才有，只能用在 `poll` / `cancel` |
| `{{secret.X}} is not declared; add it under "secrets"` | 用到的密钥要先在 `secrets` 里声明（只写名字和说明） |
| `{{config.X}} is not declared; add it under "config"` | 同上，部署配置要先在 `config` 里声明 |
| `may be absent at runtime … Use {{…?}}`（警告） | 可选且没有默认值的字段，模板里要写 `?`；或改成必填 / 给默认值 |
| `处 TODO 没改`（警告） | `new` 生成的占位内容还在（说明、URL 等），会原样出现在说明卡和请求里：逐个改掉 |
| `is declared but never referenced`（警告） | 声明了却没用到：确认是不是忘了写进请求模板 |
| `config "X" is required but was not provided` | 部署配置没有默认值时必填。`validate` 会自动填占位值并提示；`dry-run` 要真实值时用 `--config X=…` |
| `scenarios.<场景>.example is invalid` | 示例没通过该场景的校验。示例会教给 Agent，必须是对的 |
| `"…" does not exist (relative to …)` | `rules[].evidence` 或 `verified.evidence` 的路径不存在：路径相对项目根目录（`--root`，缺省当前目录），检查是否拼错 |
| `.fields: "x" is not an input field` | 规则引用的字段改名或删除了（或本来就不在 Schema 里）：改规则，或去掉 `fields`、只保留文字说明 |
| `execution.driver "x-…" is not supported (available: http)` | 能力用了第三方 driver（独立的包），当前没有加载：命令行加 `--driver <包名>`，代码里用 `createExecutor({ drivers: [...] })` 注册 |

## 参考

- [fields.md](references/fields.md)：每个字段的作用、取值、缺省值和注意事项
- [scenarios.md](references/scenarios.md)：什么时候拆场景；模型版本、执行通道、定义修订怎么区分
- [evidence.md](references/evidence.md)：rules / errors / verified 的写法；如何不花钱地验证上游；固件脱敏
- [checklist.md](references/checklist.md)：提交前与评审时的检查清单
- [examples/](examples/)：能直接通过校验的完整示例。`image.example-sync`：同步接口，文生图 / 图生图合在 `generate`，带强度的编辑拆成 `edit`；`video.example-poll`：提交 + 轮询 + 取消，结果映射与错误目录；`report.example-poll`：非 AIGC 的异步导出（表格 / PDF 两个场景、固定值）。示例对应的是虚构的 `api.example.com`，所以有意没有 `verified`；真实能力必须有
