# 示例：Cindy 插件里运行 async-exec

用 SDK 的可移植核心（`src/core.ts`）+ `cindy-media` driver，做一个在 Cindy 插件沙箱里运行的 Seedream 5 pro 生成插件。
它是对“driver 可替换”的端到端验证：能力定义是独立的 [`image.seedream-5-pro.cindy-media`](../../capabilities/image.seedream-5-pro.cindy-media/)，
与直连网关的 `image.seedream-5-pro` 不共用。

## 沙箱的约束与对应做法

| 约束 | 做法 |
|---|---|
| `main.js` 是浏览器沙箱代码，只有全局 `cindy`；随包 Node 进程无法回调 `main.js` | SDK 核心直接跑在 `main.js` 里，用 `MemoryStore` 存任务（插件重启即丢失） |
| CSP 禁止 `eval`（实测：`'unsafe-eval' is not allowed`） | 构建期用 `generateStandaloneValidators` 生成校验器，运行期 `precompiledEngine` |
| 媒体调用只能经宿主 | `cindyMediaDriver({ send: (m) => cindy.send(m) })`；清单声明 `"cindy": { "models": ["media_request"] }` |

## 文件

- `src/main.ts`：插件后台。工具：`seedream_generate`（提交，立即返回 taskId）、`seedream_task`（查询/等待，最多 25 秒）、
  `seedream_capability`（能力说明卡）、`env_check`（沙箱环境自检）、`debug_media_request`（诊断用原始直调，**临时工具**，逐次确认）。
- `build.ts`：生成预编译校验器 → esbuild 打包成 `plugin/main.js` → 由能力说明卡生成 `plugin/ghost.json` 的工具参数。
- `smoke.mjs`：在禁止字符串生成代码的 Node 里（`--disallow-code-generation-from-strings`）用模拟的 `cindy` 跑一遍打包产物。
- `plugin/`：插件包目录（`main.js` 与 `.cindy` 是构建产物，不入库）。

```bash
npx tsx examples/cindy-plugin-seedream/build.ts
node --disallow-code-generation-from-strings examples/cindy-plugin-seedream/smoke.mjs
```

然后在 Cindy 里用插件开发工具打包、安装 `plugin/` 目录。
