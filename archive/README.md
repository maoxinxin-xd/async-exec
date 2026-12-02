# archive/ — 已归档的能力定义

这里放**不再维护**的能力定义。它们不属于 `capabilities/` 能力目录，不会出现在能力清单里，也不会随 npm 包发布。

保留它们是因为里面有真实调用留下的证据（脱敏固件、实测规则），SDK 的一些回归测试仍以它们为样本。
`npm run capabilities:build` / `capabilities:check` 仍会检查这里的生成物与定义一致，避免 SDK 改了渲染方式后留下过时文件。

| 目录 | 是什么 | 现行定义 |
|---|---|---|
| [`image.seedream-5-pro.cindy-gateway/`](image.seedream-5-pro.cindy-gateway/) | 验证 SDK 时经 Cindy LLM 网关调用 Seedream 5.0 pro 的定义（2026-12-01 实测） | [`capabilities/image.seedream-5-pro/`](../capabilities/image.seedream-5-pro/)（直连火山方舟） |

归档一份定义的做法：`git mv` 到这里，id 加上能区分来源的后缀，`status` 改为 `deprecated`，在 README 开头写明原因和现行定义的位置。
