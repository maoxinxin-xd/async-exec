# AGENTS.md

给在本仓库工作的 Agent（和人）的说明。仓库是 `@miragari/async-exec`：Schema 驱动的统一异步执行器 SDK（TypeScript，ESM，Node ≥ 20）。
文档以中文为主；`README.md` 改了要同步 `README.en.md`。

## 先看这里

- **新增或修改能力定义**：用仓库里的 skill [`skills/async-exec-capability/SKILL.md`](skills/async-exec-capability/SKILL.md)，按它的工作流和检查清单做。
- **密钥**：只通过环境变量传入，绝不写进任何文件、测试、固件或提交信息。会产生费用的真实调用（`scripts/live-*.ts`、手写探测）**先问用户**。
- **提交身份**：用 GitHub 的 noreply 地址提交，不要在仓库里留下个人邮箱。

## 目录

| 路径 | 内容 |
|---|---|
| `src/` | SDK 本体。`core.ts` 可移植入口（不能引入 Node 模块）；`index.ts` Node 主入口；`sqlite.ts` / `pg.ts` / `testing.ts` 子路径入口；`internal.ts` 仅供仓库内测试和脚本使用（不发布、不导出） |
| `src/cli.ts`、`src/bin.ts` | 命令行工具 `async-exec`（new / validate / dry-run / describe / build / skill） |
| `capabilities/<id>/` | 真实能力：`capability.ts`（源）→ 生成 `capability.json`、`CAPABILITY.md`；`fixtures/` 是脱敏后的真实响应 |
| `skills/async-exec-capability/` | 维护能力定义的 skill，随 npm 包发布（`npx async-exec skill install` 安装到使用者的项目） |
| `apps/cindy-plugin/` | Cindy 插件应用（npm workspace，私有，不发布） |
| `docs/` | 规范：`SCHEMA.md`、`SCENARIOS.md`、`TEMPLATE.md`、`STORES.md`、`ARCHITECTURE.md` |
| `schema/capability.schema.json` | 元 Schema，由 `src/meta-schema.ts` 生成 |
| `test/` | node:test 测试；`test/mock-vendor.ts` 是本地模拟上游 |

## 命令

```bash
npm test                    # 全部单元 / 集成测试（不联网）
npm run typecheck
npm run check:portable      # core 入口不得引入 Node 专属模块
npm run capabilities:build  # 改了 capabilities/*/capability.ts 或 src/meta-schema.ts 后重新生成
npm run capabilities:check  # 生成物是否过期（CI / 发布前）
npm run test:pg             # 在临时 PostgreSQL 上测 PgStore（需要本机装有 PostgreSQL；测完自动删除）
npm run test:apps           # 构建并测试 apps/（Cindy 插件）
npm run cli -- <命令>       # 在仓库里运行 async-exec 命令行，如 npm run cli -- validate
npm run build
```

改动后至少跑：`npm run typecheck && npm test && npm run check:portable && npm run capabilities:check`。动了存储就加跑 `npm run test:pg`，动了插件或 core 导出就加跑 `npm run test:apps`。

## 不能破坏的约定

1. **结果不明绝不自动重发。** 超时、非幂等接口的 5xx、请求途中进程退出都进入 `unknown`，只能经 `resolve()` 结束。不要为了“更稳”加重试。
2. **能力定义是开发者的数据，SDK 只守边界。** 不要在 SDK 里写针对某个上游的特殊逻辑；上游的差异放进能力定义（字段、场景、规则、错误目录）。
3. **未知字段一律拒绝。** Schema 严格模式；不要引入 `if / then / allOf`，用场景表达。
4. **错误目录只注释、不改行为**：不改变错误码、状态、重试与幂等。
5. **可移植核心**：`src/core.ts` 能到达的代码不能引入 `node:*`、原生模块、文件加载；`npm run check:portable` 会检查。
6. **存储契约**：`src/types.ts` 的 `Store` 注释是契约，`src/testing/store-conformance.ts` 逐条测试。新增或修改存储必须让三种内置存储都通过一致性测试。
7. **只支持单实例**：一个存储同时只能被一个执行器使用（打开即独占）。不要做“多个执行器共享一个库”的半成品支持。
8. **公开 API 是收敛过的**：`src/core.ts` / `src/index.ts` 的导出就是公开 API。新增导出要想清楚是否值得长期维护；内部函数放 `src/internal.ts`。改了公开 API 要写进 `CHANGELOG.md`。
9. **证据必须真实**：能力里的 `rules[].evidence`、`verified.evidence` 指向的文件必须存在（测试会检查）；固件必须脱敏。
10. **文档和代码一起改**：改了能力定义的字段，同步 `skills/async-exec-capability/references/fields.md`（测试会检查每个字段都有说明）；改了校验报错文字，同步 SKILL.md 的“常见报错”表（测试会检查原文存在）；改了公开行为，同步 README / README.en / docs。

## 新增一个真实能力（本仓库）

按 skill 做，本仓库的约定是：

1. `npm run cli -- new <id> --ts`，然后把生成的 `capabilities/<id>/capability.ts` 里的导入改成 `../../src/core.js`（与现有能力一致）
2. 写定义，`npm run cli -- validate capabilities/<id>`、`npm run cli -- dry-run capabilities/<id> …`
3. 在 `test/` 里为 `enforcedBy: "sdk"` 的规则写测试（参照 `test/seedream-pro.test.ts`、`test/cindy-media.test.ts`）
4. 真实验证（先问用户）后把脱敏响应放进 `fixtures/`，补 `rules` / `errors` / `verified`
5. `npm run capabilities:build`，提交生成物

## 发布

1. 升 `package.json` 的 `version`，在 `CHANGELOG.md` 写变更（中英）
2. `npm publish`：`prepublishOnly` 会依次跑类型检查、测试、可移植检查、能力漂移检查和干净构建；包名 `@miragari/async-exec`，公开发布
3. npm 账号开了两步验证，发布时需要用户在浏览器里确认；**发布前先征得用户同意**，并先把代码推送到 GitHub（README 里的文档链接指向 GitHub）
