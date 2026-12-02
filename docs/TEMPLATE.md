# 模板微语言规范（v1）

Capability Schema 里所有出现在 `http.*.url / headers / query / body` 的字符串，都按这套微语言解析。
**它只有“引用”，没有表达式。** 解析器（`src/template-lang.ts`）同时服务于注册时的静态检查和运行时渲染，两边语义一致。

## 语法

```
tag    = "{{"  ws?  ref  "?"?  ws?  "}}"
ref    = "secret." NAME
       | "config." NAME
       | ROOT ( "." SEG )*
ROOT   = "input" | "taskId" | "remoteId"
SEG    = [A-Za-z0-9_-]+           对象键或数组下标
NAME   = [A-Za-z_][A-Za-z0-9_]*
```

| 引用 | 含义 |
|---|---|
| `{{input}}` | 整个（补全默认值后的）入参 |
| `{{input.a.b}}` `{{input.images.0}}` | 入参里的路径；数组用数字下标 |
| `{{secret.NAME}}` | 由 `SecretProvider` 提供，不落库；须先在能力的 `secrets` 里声明（见 [SCHEMA.md](SCHEMA.md#密钥-secrets)） |
| `{{config.NAME}}` | 部署期配置（非密钥），如 base URL；须在能力的 `config` 里声明，见下 |
| `{{taskId}}` | 本任务 id（可用作幂等键） |
| `{{remoteId}}` | 上游任务 id，**仅 poll / cancel 请求可用** |
| 末尾 `?` | 可选：值缺失时省略（见下） |

## 语义

1. **整串只有一个标签** → 保留原始类型：`"size": "{{input.size}}"` 渲染出整数，`"{{input}}"` 渲染出对象。
2. **标签与文本混合** → 字符串插值：数字/布尔转字符串，对象/数组转 JSON 字符串。**URL 里的插值自动 `encodeURIComponent`**。
3. **可选 `?`**：值为 `undefined`（缺失）时 → 对象里**省略该键**、数组里**省略该元素**、插值里**替换为空串**。显式 `null` 是值，不算缺失。
4. **非可选引用缺失** → 运行时 `CONFIG` 错误（`Missing value for {{input.x}}`），任务 `failed`，不发请求。
5. 模板结构本身是 JSON 树，只替换其中的值，**不拼接 JSON 文本**，因此用户输入里的引号、换行不会破坏请求体。

## 部署期配置 `{{config.NAME}}`

同一份 Schema 要在不同环境（测试/生产/本地 mock）使用时，把会变的非密钥值（最常见是 base URL）声明成配置：

```ts
defineCapability({
  config: {
    BASE_URL: { type: "string", default: "https://api.example.com",
                pattern: "^https?://[^\\s?#]*[^\\s/?#]$", description: "根地址，不带结尾斜杠" },
    LIMIT:    { type: "number", default: 5 },
    TAG:      { required: false },            // 可选配置，引用时写 {{config.TAG?}}
  },
  http: { submit: { method: "POST", url: "{{config.BASE_URL}}/v1/images", body: { limit: "{{config.LIMIT}}" } } },
  // …
});

createExecutor({
  store,
  config:           { BASE_URL: "https://staging.example.com" },        // 全局
  capabilityConfig: { "image.gen": { BASE_URL: "https://x.example.com" } }, // 按能力覆盖
  // 或：config: envConfig("MYAPP_")   读取 MYAPP_BASE_URL → BASE_URL
});
```

| 规则 | 说明 |
|---|---|
| 声明字段 | `type`（string/number/boolean，默认 string）、`default`、`required`、`description`、`pattern`（仅 string）、`enum` |
| 优先级 | `capabilityConfig[能力 id]` > 全局 `config` > 声明的 `default` |
| 必填 | 没有 `default` 且 `required` 不为 false 即必填；**注册时**缺失就拒绝，错误里带 `description` |
| 类型转换 | 提供的值（常是环境变量里的字符串）按声明转成 number/boolean；转不了、不匹配 `pattern`/`enum` 都在注册时拒绝 |
| 不编码 | URL 插值里，`config` 的值**原样插入**（可信的部署配置，常含 `https://`）；入参、密钥等仍做 URL 编码 |
| 保留类型 | 整串引用保留类型：`"limit": "{{config.LIMIT}}"` 渲染成数字 |
| 读取时机 | **每次发请求时**从运行中的 executor 读取，**不进任务快照**。重启时改 base URL，在途任务（轮询、取消）随之改用新地址 |
| 快照里引用了现在不可用的配置 | 该任务按 `failed/CONFIG` 处理，不发请求 |
| 不要放密钥 | 配置不脱敏。密钥用 `{{secret.NAME}}` |

静态检查：引用了**未声明**的配置 → 拒绝注册（并给出声明写法）；声明了但从未引用 → 警告；可选且无默认值却没写 `?` → 警告。
`register()` 返回的报告里 `config` 列出该能力引用的配置名。

## 明确不支持（注册时直接报错）

| 写法 | 原因 |
|---|---|
| `{{#if …}}` `{{#each …}}` `{{^x}}` `{{/x}}` | 条件、循环 |
| `{{> partial}}` `{{! 注释 }}` `{{{x}}}` `{{&x}}` | 其他引擎的特殊标签 |
| `{{= … }}` | **保留给将来的声明式表达式层**（计划用 CEL），现在报“暂不支持” |
| `{{a + 1}}` `{{a \| upper}}` `{{a ? b : c}}` `{{a == 1}}` | 表达式、过滤器、三元、比较 |
| `{{input.a[0]}}` `{{input..a}}` | 方括号/空段；下标写 `input.a.0` |
| `{{taskId.x}}` | 字符串没有子字段 |
| 字面量 `{{` | 没有转义。`{{` 永远开始一个标签；字面量 `}}` 可以出现在文本里 |

**区分大小写**；标签内两侧允许空白，但 `?` 必须紧跟在引用后面。

## 注册时静态检查

`executor.register(def)` 在抛错前会**一次性列出所有问题**，每条带精确位置（如 `http.submit.body.a.b[1]`）。

### 错误（拒绝注册）

- 任何语法错误。
- `{{input.x}}` 引用了入参 Schema 里**没有声明**的字段——即使带 `?`。
  严格模式下未声明字段会被拒绝，所以这样的引用永远不可能有值，必然是写错了。
  路径会逐层检查，并指出具体哪一层不存在。
- `{{remoteId}}` 出现在提交请求里。
- `{{secret.X}}` 引用了能力里没有声明的密钥（`secrets`）；声明了没用到只给警告。
- `{{config.X}}` 引用了能力里没有声明的配置；配置声明本身写错；必填配置没提供、类型/`pattern`/`enum` 不符。
- `url` 的字面前缀不是 `http://` / `https://`（整串是单个引用除外）。
- 提取路径（`completion.remoteId / status.path / result / error / progress`）不在支持的子集内。
- `intentMap` 不自洽：触发字段未声明、取值不在该字段的 `enum` 里、补丁里的键未声明。

### 警告（允许注册，经 `logger` 与 `register()` 返回值报告）

- 引用了**可选且没有默认值**的入参，但没有写 `?`，运行时可能缺值。
  默认值/必填按整条路径判断：`{{input.opts.b}}` 即使 `b` 有默认值，只要 `opts` 本身可选且无默认值，也不保证存在。
  由 `intentMap` 补充的字段不警告。
- 入参里声明了、但没有任何模板或 `intentMap` 引用的字段（整体引用 `{{input}}` 时不检查）。

入参 Schema 若使用 `allOf / anyOf / oneOf / $ref / if-then-else / patternProperties`，或对象是开放的（`additionalProperties: true/schema`），
静态检查**无法判断就放行**，不会误报。

### 有场景的能力

模板引用按**每个场景**分别检查，详见 [SCENARIOS.md](SCENARIOS.md#静态检查注册时)：只在部分场景存在的字段，引用时必须写 `?`，否则注册即报错；
场景 `fixed` 的字段对模板视为“必有”（仅限拥有它的场景）。

### 注册报告

```ts
const report = executor.register(def);
report.warnings   // string[]
report.inputRefs  // ["input.opts.a", "input.prompt"]   去重排序
report.secrets    // ["A_KEY", "B_KEY"]                 注册方可据此检查 SecretProvider 是否齐全
report.config     // ["BASE_URL"]                       引用的部署配置名
report.scenarios  // ["generate","layers","rgba"]        场景名（无场景为 []）
report.portable   // false = 依赖不可移植的代码钩子
```

## 提取路径（`completion.*`）

只支持确定性子集，取值必须是**一个确定的位置**：

```
path = "$" ( "." key | "[" digits "]" | "['" text "']" | '["' text '"]' )*
```

不支持通配 `*`、递归 `..`、过滤 `[?()]`、切片 `[0:2]`、并集 `[0,1]`。
这个子集同时是 JSONPath、JSON Pointer 和 RFC 9535 的交集，将来更换实现不会破坏已有 Schema。

## 演进规则

- 新增能力只能通过**此前报错的语法位**引入（目前预留 `{{= … }}`），不会改变已有合法写法的含义。
- 任务保存的是提交时的 Schema 快照；语言升级后，旧快照仍按其提交时的语义执行。
