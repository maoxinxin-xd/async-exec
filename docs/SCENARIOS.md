# 场景（Scenarios）

一个能力常有几种用法，每种用法的必填项、可选项、禁用项都不同。过去用 JSON Schema 的 `allOf / if / then` 去描述
“在什么情况下哪些字段被禁用”，难读、报错晦涩，而且 LLM 工具调用的严格模式根本不接受这些关键字。

**场景把条件逻辑变成结构**：每种用法一份自己的**扁平** Schema。没声明的字段就是不允许（严格模式本来就拒绝未知字段），
所以“图层拆分不能传 `background`”不需要任何规则——`layers` 场景里根本没有这个字段。定义仍然是**纯数据**（可存 JSON/YAML、可跨语言）。

## 什么时候拆场景

**判断方法：不写 `if / then / allOf`，能不能用一份扁平 Schema 把这个能力的规则说完整？** 能 → 不拆（只有一种用法时干脆不定义 `scenarios`）；不能 → 拆。

| 需要拆 | 例子（Seedream 5.0 pro） |
|---|---|
| 必填项不同 | 图层拆分必须有 `image` |
| 数量或取值范围不同 | 图层拆分恰好 1 张图；`size` 只能用档位 |
| 某些字段在这种用法下禁止 | 图层拆分不能传 `background` |
| 有一个“开关”决定用法 | `layer_decomposition: true` 放进场景的 `fixed` |

**不需要拆**：只是某个可选字段传或不传（文生图 / 图生图通常只差 `image`），或只是功能叫法不同。
上游**明确拒绝**某个字段组合（如“有 `strength` 却没带图”）才算真实约束，这时拆出单独的场景；上游只是忽略它，就在字段说明里写清楚。

**模型版本、执行通道不用场景区分**，用不同的能力 id：场景只能覆盖入参，并发上限、超时、出参、执行方式、版本与验证状态都是整个能力共用的。
完整说明见 skill 里的 [scenarios.md](../skills/async-exec-capability/references/scenarios.md)。

## 写法

```ts
defineCapability({
  id: "image.seedream-5-pro",
  input: { type: "object", properties: { /* 各场景共享的字段：response_format、watermark… */ } },
  scenarios: {
    generate: {
      summary: "文生图、单图生图、多图融合。",
      when: "要凭文字生成新图，或以 1–10 张参考图为依据重绘时用。要拆图层用 layers。",
      input: {
        required: ["prompt"],
        properties: { prompt: {…}, image: {…}, size: {…} },
      },
      checks: [{ kind: "pixelArea", field: "size", min: 921600, max: 4624220, ratio: [0.0625, 16] }],
      example: { prompt: "一只橘猫", size: "1K" },
    },
    layers: {
      fixed: { layer_decomposition: true },       // SDK 自动合入，调用方不用也不能传
      input: { required: ["image"], properties: { image: {…}, size: { enum: ["1K", "1.5K", "2K", "auto"] } } },
      example: { image: "https://example.com/a.png" },
    },
  },
  // …http / completion / policy 不变
});
```

调用：`executor.submit("image.seedream-5-pro#layers", { image })`。

## 字段

| 字段 | 说明 |
|---|---|
| `summary` / `when` | 一句话说明，以及什么时候该用/不该用（给人和 agent 看） |
| `input.properties` | 逐键**覆盖**共享字段，或新增字段（同名则整体替换共享定义） |
| `input.required` | **替换**共享的 required；不写则沿用共享 required 中仍存在的字段 |
| `omit` | 从共享字段里去掉这些 |
| `fixed` | 校验通过后合入最终入参的固定值。不能与场景可见的入参字段重名 |
| `checks` | 内置检查（见下） |
| `example` | 最小可用示例。**注册时按本场景完整校验**，写错直接拒绝注册 |

场景 = 共享 `input` + 上面这些增量，由 SDK 在注册时合并成该场景的扁平 Schema（`project()`），**不依赖 JSON Schema 关键字**。

## 寻址

- 有场景的能力必须写 `id#场景`。缺失、场景不存在、给没有场景的能力写了 `#场景` 都是**调用方式错误**，直接抛 `ScenarioError`（带可选场景列表），不是入参校验失败。
- 没有场景的能力继续只用 `id`，旧写法完全兼容。
- 任务记录带 `scenario`；`clientRequestId` 去重按 `(能力, 场景, key)`；`list({ scenario })` 可过滤。

## 表达力：规则放哪

| 规则 | 放哪 |
|---|---|
| 某用法下必填/禁用/只能取某些值 | **结构**：场景自己的 `required` / 没声明该字段 / `enum` |
| 字符串或数组（如 `image`） | `"type": ["string","array"]`，`minLength` 只约束字符串，`items/minItems/maxItems` 只约束数组，不需要 `oneOf` |
| 档位或 `宽x高` | 一条 `pattern` 正则，不需要 `anyOf` |
| 总像素范围、宽高比（算术） | **内置检查** `pixelArea` |
| 输入图是否带透明通道等内容层面的规则 | 写进能力说明，交给上游校验 |
| 极少数确实复杂的逻辑 | **代码钩子**（最后手段，见下） |

### 内置检查 `pixelArea`

```ts
{ kind: "pixelArea", field: "size", min?: number, max?: number, ratio?: [min, max] }
```

对 `宽x高` 形式的字符串检查总像素与宽高比（含端点）。不是 `宽x高` 的值（档位 `"1K"`、缺省）跳过，由 Schema 负责。
Schema 校验先于检查：类型不对时只报 Schema 的错。注册时校验检查本身：未知 kind、字段不在本场景、`min > max`、非法 `ratio`、空检查都会拒绝。

### 内置检查 `count`

```ts
{ kind: "count", field: "content", where?: { role: "first_frame" }, min?: number, max?: number, label?: "first-frame images" }
```

统计数组字段里满足 `where` 的元素个数（`where` 的值可以是单个值或候选列表，按元素顶层键比较；不写统计全部）。
用于“content 数组 + role”形式的接口：例如首尾帧场景要求恰好 1 张首帧、1 张尾帧，参考场景限制参考图最多 30 张。
字段缺失按 0 个计。注册时校验：字段必须是数组、`min`/`max` 为非负整数且至少一个、`where` 非空。

### 代码钩子（最后手段，**不可移植**）

```ts
hooks: { validate: { description: "提示词不得包含手机号，防止个人信息进入上游", run(input, { scenario }) { return ["…"]; } } }
```

- 只在 TS 里可用：不能序列化、不进任务快照、agent 和其他语言实现都看不到它的逻辑。
- 因此**必须附 ≥10 字的 `description`** 说明它在做什么；注册报告里 `portable: false`，并给出警告；说明卡同样标记。
- 在 Schema 与内置检查**之后**运行；拿到的入参不含 `fixed`，带场景信息；返回字符串数组即问题（→ `failed/VALIDATION`），抛异常 → `failed/CONFIG`；支持异步。
- 能用场景结构或内置检查表达的，不要用它。

## 报错能自救

场景让 SDK 知道“这个字段在哪儿可用”，报错不再只是 `additionalProperties`：

```
unknown field "prompt" in scenario "layers": it is available in scenario "generate", "rgba" (use "t#generate"). Fields available here: model, image, size
field "layer" cannot be set in scenario "generate": scenario "layers" sets it automatically (use "t#layers")
unknown field "promt" — did you mean "prompt"?. Fields available: prompt, size
/size must be one of: "1K", "1.5K", "2K"
```

`TaskError.details` 是结构化问题列表：`[{ path, keyword, message, allowed? }]`。无场景的能力同样享受 “did you mean”、字段清单、枚举合法值。

## 静态检查（注册时）

模板引用按**每个场景**分别检查（`{{input.x}}` 在每个场景里都必须可得）：

- 所有场景都没有的字段 → 错误（与无场景能力同样措辞）。
- **只在部分场景存在**、且没写 `?` → **错误**：在缺字段的场景里运行时必然 `Missing value`，注册时就拦下，提示改成 `{{input.x?}}`。
- 场景 `fixed` 的字段对模板视为“必有”；仅在拥有它的场景里存在，所以在其他场景引用仍需 `?`。
- 可选且无默认值的警告带 `[scenario "…"]` 标签；“声明了没引用”按所有场景的并集，`fixed` 不算。
- 场景定义本身：非法名字、未知键、`omit` 了不存在的共享字段、`fixed` 与可见字段重名、`required` 里有场景没有的字段、检查定义错误、示例不合法，一次性报全并带位置。

## 部署层默认值

`defaults` 的键可以是 `id`（所有场景）或 `id#场景`（仅该场景，优先）。**只补该场景可见的字段**，其余静默忽略，
所以能力级默认值（如 `quality`）不会因为“别的场景才有这个字段”而破坏本场景；也不能覆盖场景的 `fixed`。`intentMap` 的补丁同理。

## 说明卡

```ts
executor.listCapabilities();   // 每个可调用地址一张卡（有场景的能力每个场景一张）
executor.describe("image.seedream-5-pro#layers");
// { id, address, scenario, version, description, summary, when,
//   inputSchema,   // 校验用的那份：已合并为扁平 Schema，没有 allOf/if/then，根上 additionalProperties:false
//   fixed, checks, example, outputSchema, portable }
```

`inputSchema` 就是校验用的那一份，agent 看到的与 SDK 执行的永远一致。因为没有条件关键字，可以直接用作 LLM 工具调用的参数 Schema。

## 从无场景迁移

旧的“一个平铺 Schema + `allOf/if/then`”写法仍然完全支持。迁移建议：先把条件分支对应的用法列成场景，
把原有的校验用例作为验收标准（`test/route.ts` 是把旧入参翻译成“场景 + 入参”的适配器，迁移前后的断言一条不改）。
