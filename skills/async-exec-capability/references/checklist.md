# 检查清单

## 提交前（新增或修改能力）

**身份**
- [ ] 能力 id 对应**一个模型版本 + 一个执行通道**；不同版本、不同通道没有挤在同一个能力里
- [ ] 改了定义就升了 `version`；`status` 与验证程度相符（没真实调用过的不是 `stable`）
- [ ] `description` 说清楚做什么、是否计费、结果多久有效

**入参**
- [ ] `input` 只有确认支持的字段；上游会拒绝或静默忽略的字段没有放进来
- [ ] 每个字段都有 `description`；有缺省值的写了 `default`
- [ ] 约束用 Schema / 场景 / `checks` 表达，没有 `if / then / allOf`
- [ ] 只在字段规则不同时才拆场景；每个场景有 `summary`、`when`、`example`

**请求**
- [ ] base URL 用 `{{config.BASE_URL}}`，没有写死；密钥用 `{{secret.X}}` 并在 `secrets` 里声明
- [ ] 轮询 / 取消请求也带了鉴权头
- [ ] `npx async-exec dry-run` 看过每个场景的实际请求，和上游文档一致

**完成与策略**
- [ ] `completion.status.map` 列全了上游的状态值
- [ ] `output` 写了结果里依赖的字段
- [ ] 计费接口 `policy.idempotent: false`；`submitTimeoutMs` / `deadlineMs` 覆盖实测的最慢耗时；`concurrency` 按上游限流设置

**证据**
- [ ] 每条 `rules` 有 `enforcedBy`；不是 `none` 的都有 `verified` 日期和 `evidence`
- [ ] 常见上游错误在 `errors` 里有 `hint`；5xx / 超时的提示告诉人去核对并用 `resolve()`
- [ ] `verified.notes` 写了哪些**没验证**
- [ ] 固件已脱敏（签名链接、密钥、账号、邮箱）；搜索确认没有漏网

**工具**
- [ ] `npx async-exec validate` 没有 ✗；⚠ 警告逐条确认过
- [ ] `npx async-exec build` 生成了最新的 `CAPABILITY.md`（TS 定义同时生成了 `capability.json`）
- [ ] 没有任何密钥进入文件或提交

## 评审时重点看

- 新增字段有没有证据说明上游真的支持？
- 收紧的规则会不会让以前合法的调用失败？有没有在说明里写清楚、升了版本？
- `idempotent`、`rejectOn5xx` 改成 `true` 的依据是什么？（错设会导致重复计费）
- 错误目录有没有把结果不明的错误说成“可以重试”？

## 放进 CI

```bash
npx async-exec validate            # 有 ✗ 时退出码 1
npx async-exec build --check       # 生成物过期时退出码 1
```

TS 写的定义需要能执行 TypeScript：`npx tsx node_modules/.bin/async-exec validate`。
