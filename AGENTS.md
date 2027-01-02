# AGENTS.md

给在本仓库工作的 Agent（和人）的说明。仓库是 `@miragari/async-exec`：Schema 驱动的统一异步执行器 SDK（TypeScript，ESM，Node ≥ 20）。
文档以中文为主；`README.md` 改了要同步 `README.en.md`。

**这个仓库只放通用 SDK，不放任何领域内容。** 具体的能力定义、第三方 driver、应用都在各自的仓库里：
AIGC 能力目录在 [aigc-capabilities](https://github.com/maoxinxin-xd/aigc-capabilities)，Cindy 宿主 driver 与插件在 [async-exec-cindy](https://github.com/maoxinxin-xd/async-exec-cindy)。
它们只依赖本包的公开 API；需要它们的东西时，先在这里补公开 API，而不是把它们搬回来。

## 先看这里

- **维护能力定义的方法**写在随包发布的 skill [`skills/async-exec-capability/SKILL.md`](skills/async-exec-capability/SKILL.md) 里；真实能力在能力目录仓库里维护。
- **密钥**：只通过环境变量传入，绝不写进任何文件、测试、固件或提交信息。
- **提交身份**：用 GitHub 的 noreply 地址提交，不要在仓库里留下个人邮箱。

## 目录

| 路径 | 内容 |
|---|---|
| `src/` | SDK 本体。`core.ts` 可移植入口（不能引入 Node 模块）；`index.ts` Node 主入口；`sqlite.ts` / `pg.ts` / `indexeddb.ts` / `testing.ts` 子路径入口（`indexeddb.ts` 同样不能引入 Node 模块）；`internal.ts` 仅供仓库内测试和脚本使用（不发布、不导出） |
| `src/cli.ts`、`src/bin.ts` | 命令行工具 `async-exec`（new / validate / dry-run / describe / build / skill；`--driver` 加载第三方 driver） |
| `skills/async-exec-capability/` | 维护能力定义的 skill，随 npm 包发布（`npx async-exec skill install` 安装到使用者的项目） |
| `docs/` | 规范：`SCHEMA.md`、`SCENARIOS.md`、`TEMPLATE.md`、`STORES.md`、`ARCHITECTURE.md` |
| `schema/capability.schema.json` | 元 Schema，由 `src/meta-schema.ts` 生成 |
| `test/` | node:test 测试；`test/mock-vendor.ts` 是本地模拟上游；`test/fixtures/` 是中性的样例能力（`report.export`、`text.echo`）和样例第三方 driver（`x-echo`） |

## 命令

```bash
npm test                    # 全部单元 / 集成测试（不联网）
npm run typecheck
npm run test:browser        # 在真实 Chrome 里测 IndexedDBStore（需要本机装有 Chrome；用一次性用户目录）
npm run check:portable      # core 和 indexeddb 入口不得引入 Node 专属模块
npm run schema:build        # 改了 src/meta-schema.ts 后重新生成 schema/capability.schema.json
npm run schema:check        # 元 Schema 是否过期（CI / 发布前）
npm run test:pg             # 在临时 PostgreSQL 上测 PgStore（需要本机装有 PostgreSQL；测完自动删除）
npm run cli -- <命令>       # 在仓库里运行 async-exec 命令行，如 npm run cli -- validate
npm run build
```

改动后至少跑：`npm run typecheck && npm test && npm run check:portable && npm run schema:check`。动了存储就加跑 `npm run test:pg` 和 `npm run test:browser`。
动了公开 API、`Driver` 接口或命令行，要在依赖本包的仓库（aigc-capabilities、async-exec-cindy）里用本地构建验证一遍（`npm pack` 后安装 tgz）。

## 不能破坏的约定

1. **结果不明绝不自动重发。** 超时、非幂等接口的 5xx、请求途中进程退出都进入 `unknown`，只能经 `resolve()` 结束。不要为了“更稳”加重试。
2. **能力定义是开发者的数据，SDK 只守边界。** 不要在 SDK 里写针对某个上游或某个领域的特殊逻辑；上游的差异放进能力定义（字段、场景、规则、错误目录），特殊的执行方式做成独立包里的 `x-` driver。内置 driver 只有 `http`。
3. **未知字段一律拒绝。** Schema 严格模式；不要引入 `if / then / allOf`，用场景表达。
4. **错误目录只注释、不改行为**：不改变错误码、状态、重试与幂等。
5. **可移植核心**：`src/core.ts` 能到达的代码不能引入 `node:*`、原生模块、文件加载；`npm run check:portable` 会检查。
6. **存储契约**：`src/types.ts` 的 `Store` 注释是契约，`src/testing/store-conformance.ts` 逐条测试。新增或修改存储必须让四种内置存储都通过一致性测试。
7. **只支持单实例**：一个存储同时只能被一个执行器使用（打开即独占）。不要做“多个执行器共享一个库”的半成品支持。
8. **公开 API 是收敛过的**：`src/core.ts` / `src/index.ts` 的导出就是公开 API。新增导出要想清楚是否值得长期维护；内部函数放 `src/internal.ts`。改了公开 API 要写进 `CHANGELOG.md`。
9. **证据必须真实**：能力里的 `rules[].evidence`、`verified.evidence` 指向的文件必须存在（`validate` 会检查）；固件必须脱敏。
10. **文档和代码一起改**：改了能力定义的字段，同步 `skills/async-exec-capability/references/fields.md`（测试会检查每个字段都有说明）；改了校验报错文字，同步 SKILL.md 的“常见报错”表（测试会检查原文存在）；改了公开行为，同步 README / README.en / docs。

## 测试用的样例

测试只用 `test/fixtures/` 里的中性样例，不引用任何真实上游的定义。需要新的形状（新的场景写法、新的 driver 行为）时，扩充样例或在测试里内联一个最小定义。

## 发布

1. 升 `package.json` 的 `version`，在 `CHANGELOG.md` 写变更（中英）
2. `npm publish`：`prepublishOnly` 会依次跑类型检查、测试、可移植检查、元 Schema 检查和干净构建；包名 `@miragari/async-exec`，公开发布
3. npm 账号开了两步验证，发布时需要用户在浏览器里确认；**发布前先征得用户同意**，并先把代码推送到 GitHub（README 里的文档链接指向 GitHub）
