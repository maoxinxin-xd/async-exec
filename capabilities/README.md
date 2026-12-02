# capabilities/

能力定义：一个能力一个目录。标准结构、边界和各字段的含义见 [docs/SCHEMA.md](../docs/SCHEMA.md)。

| 目录 | 能力 | 状态 |
|---|---|---|
| [`image.seedream-5-pro/`](image.seedream-5-pro/) | Seedream 5.0 pro（火山方舟直连）：文生图 / 图生图 / 多图融合 / 图层拆分 / 图生透明 | 🧪 按官方文档编写并用模拟上游测试，**尚未真实调用** |
| [`image.seedream-5-pro.cindy-media/`](image.seedream-5-pro.cindy-media/) | Seedream 5.0 pro（driver: cindy-media，只能在 Cindy 插件里用）：文生图 / 图生图 / 多图融合 | ✅ 文生图、单图生图经插件真实生成；多图融合未在该通道实测 |
| [`video.seedance-2-5/`](video.seedance-2-5/) | Seedance 2.5（火山方舟直连）：文生 / 首帧 / 首尾帧 / 全模态参考 / 视频编辑 / 视频延长 | 🧪 按官方文档编写并用模拟上游测试，**尚未真实调用** |
| [`video.seedance-2-5-flash/`](video.seedance-2-5-flash/) | Seedance 2.5 flash（火山方舟直连）：同上，素材上限与分辨率更低 | 🧪 同上 |

`_shared/` 放共享代码（方舟公共常量、Seedance 2.5 两个变体的定义工厂），不是能力目录。

不再维护的定义（如早期经 Cindy LLM 网关验证的 Seedream 5.0 pro）归档在仓库根目录的 [`archive/`](../archive/)，不在这个目录里。

## 一个能力目录里有什么

| 文件 | 说明 |
|---|---|
| `capability.json` | **权威定义**（纯数据）。可由 `capability.ts` 生成，也可直接手写（`.yaml` 同样支持） |
| `capability.ts` | 可选的写作辅助：用 TS 复用常量、写注释，默认导出定义 |
| `CAPABILITY.md` | 由定义**生成**的说明（场景、字段、规则、错误目录、验证状态），请勿手改 |
| `README.md` | 手写的叙述：背景、怎么复跑、已知的坑 |
| `fixtures/` | 真实响应固件（已脱敏），既是测试数据，也是规则的证据 |

## 常用命令

```bash
npm run capabilities:build    # capability.ts → capability.json / CAPABILITY.md，并生成 schema/capability.schema.json
npm run capabilities:check    # 只检查有没有漂移（测试里也有同样的检查）
```

在代码里使用：

```ts
import { createExecutor, registerDir, registerFile, envSecrets } from "@miragari/async-exec";

const ex = await createExecutor({ store, secrets: envSecrets() });
registerDir(ex, "capabilities");             // 加载并注册每个目录里的 capability.json / .yaml（Node 入口才有）
// 或 registerFile(ex, "capabilities/image.seedream-5-pro/capability.json")
// 注意：cindy-media 能力只能在 Cindy 插件里执行，注册不受影响
```

## 新增一个能力

完整流程和每个字段的说明见 skill：[skills/async-exec-capability](../skills/async-exec-capability/SKILL.md)。要点：

1. `npm run cli -- new <id> --ts` 新建目录，把 `capability.ts` 里的导入改成 `../../src/core.js`；写完用 `npm run cli -- validate capabilities/<id>` 和 `npm run cli -- dry-run capabilities/<id>` 检查，最后 `npm run capabilities:build`。
2. 每个场景写一个 `example`：注册时会按该场景完整校验，示例写错直接拒绝注册。
3. 用真实调用验证（脚本写在 `scripts/`），把脱敏后的响应存到 `fixtures/`，作为 `rules` / `verified` 的证据。
4. 把踩到的坑写成 `rules`（带 `enforcedBy`、`verified`、`evidence`），把上游的错误写进 `errors`（`hint`、`nextAction`）。
5. 在 `secrets` 里声明用到的密钥（名字与说明，值不进定义）；执行方式写 `execution`（`driver` 缺省 http）；启动时调用 `executor.verifySecrets()` 早点发现缺密钥。
6. 计费等业务字段放 `x-*`；需要自己算结果里的字段才用结果钩子（最后手段，不可移植）。
