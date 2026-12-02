# Cindy 插件：Seedream 5 Pro（async-exec）

在 Cindy 插件沙箱里运行 async-exec：经宿主的媒体直调（`media_request`）调用 Seedream 5 Pro，提交即返回任务号，生成在后台进行，可随时查询。
使用当前 Cindy 账号的模型额度，网关、凭证与计费都由宿主管理，插件里没有任何密钥。

能力定义是独立维护的 [`image.seedream-5-pro.cindy-media`](../../capabilities/image.seedream-5-pro.cindy-media/)，
与直连网关的 `image.seedream-5-pro` 不共用。插件读的是它的 `capability.json`（权威格式）。

## 工具

| 工具 | 作用 |
|---|---|
| `seedream_generate` | 文生图 / 图生图 / 多图融合。立即返回 `taskId`；参数不合法时任务直接 `failed`（`nextAction=fix_input`），不发请求。可选 `clientRequestId` 防重复扣费 |
| `seedream_task` | 查询任务，未完成时最多等 25 秒。未完成时给出 `phase`（`queued` / `waiting_upstream`）和 `waitedSeconds`；`raw: true` 附带完整上游响应 |
| `seedream_capability` | 能力说明卡：扁平入参 Schema、规则（谁保证、证据）、错误目录、验证状态 |
| `env_check` | 沙箱环境自检（是否禁止 eval、校验引擎、构建版本），不发请求 |

耗时参考：文生图约 20 秒，带参考图约 1 分钟。任务存在插件内存里，插件重启后会丢失。

## 结构

```
apps/cindy-plugin/
├── src/
│   ├── app.ts        工具逻辑：只依赖一个 send（宿主媒体直调），可直接测试
│   ├── main.ts       沙箱入口：换成预编译校验器，接宿主的 tool-call / tool-result
│   └── manifest.ts   ghost.json 的唯一来源（工具声明、版本、releaseNotes）
├── scripts/build.ts  预编译校验器 → esbuild 打包 main.js → 写 ghost.json
├── test/
│   ├── app.test.ts       工具与清单（模拟宿主）
│   ├── bundle.test.ts    在 --disallow-code-generation-from-strings 下运行打包产物
│   └── run-bundle.mjs    上面那个测试实际执行的脚本
└── plugin/           插件包目录：ghost.json、README.md 入库；main.js 与 .cindy 是构建产物
```

SDK 与能力定义通过 `tsconfig.json` 的路径映射引用（`@miragari/async-exec`、`@miragari/async-exec/core`、`@capabilities/*`），
tsx 与 esbuild 都按它解析，所以改了 SDK 源码不需要先编译 `dist/`。

## 沙箱约束与对应做法

| 约束 | 做法 |
|---|---|
| `main.js` 是浏览器沙箱代码，只有全局 `cindy`；随包 Node 进程无法回调 `main.js` | SDK 可移植核心直接跑在 `main.js` 里，用 `MemoryStore` |
| CSP 禁止 `eval`（实测：`'unsafe-eval' is not allowed`） | 构建期 `generateStandaloneValidators`，运行期 `precompiledEngine`；结果与 Ajv 运行时一致 |
| 媒体调用只能经宿主 | `cindyMediaDriver({ send: (m) => cindy.send(m) })`；清单声明 `"cindy": { "models": ["media_request"] }` |

## 开发

```bash
# 在仓库根目录
npm run app:cindy:build            # 或：npm run build -w @async-exec/cindy-plugin
npm run test:apps                  # 构建 + 全部测试
npm run typecheck:apps

# 打包、安装：在 Cindy 里用插件开发工具对 apps/cindy-plugin/plugin/ 打包或安装
```

改了能力定义或 `src/manifest.ts` 后要重新构建：测试会核对入库的 `plugin/ghost.json` 与源码生成的一致。
升级插件时改 `src/manifest.ts` 里的 `PLUGIN_VERSION` 与 `RELEASE_NOTES`（并同步 `package.json` 的 `version`）。
