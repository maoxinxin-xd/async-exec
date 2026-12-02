# 能力 id、场景、版本怎么分

## 三个维度，各用各的字段

| 维度 | 例子 | 用什么区分 |
|---|---|---|
| 模型 / 模型版本 | Seedream 4.5 和 5.0 pro | **不同的能力 id**：`image.seedream-4-5`、`image.seedream-5-pro` |
| 执行通道 | 直连官方接口；经 Cindy 宿主 | **不同的能力 id**：`image.seedream-5-pro`、`image.seedream-5-pro.cindy-media`。即使背后是同一个网关，也各自独立维护定义和证据，不共用 |
| 同一模型的不同用法 | 普通生图；图层拆分；透明背景 | **场景**：`#generate`、`#layers`、`#rgba`，只在字段规则不同时拆 |
| 定义本身的修订 | 改了规则、加了字段 | **`version`**：`"1"` → `"2"` |

为什么模型版本不放进场景：场景只能覆盖**入参**（字段、必填、去掉哪些、固定值、检查、示例、说明）。下面这些是整个能力共用的，场景改不了：

- 并发上限（按能力 id 计数）：上游限流通常按模型算，放在一个能力里会互相堵塞
- 超时、截止时间、重试策略：不同模型耗时差别很大
- 出参 Schema：新版本多出的结果字段只能放宽校验
- 执行方式：新版本换了接口或通道就放不进去
- `version`、`status`、`verified`：没法分别标注“4.5 稳定、5 实验中”

例外：几个版本**只差 model 名**（同一模型的不同日期快照，接口、字段、限制、价格都一样）时，可以把 `model` 做成 `input` 里的 `enum` 字段，不拆能力也不拆场景。

同一系列的能力用相同的 `tags`（如 `["image", "seedream"]`），需要时再加 `x-model-version` 之类的自定义字段，调用方按标签筛选。

## 什么时候拆场景

**判断方法：不写 `if / then / allOf`，能不能用一份扁平 Schema 把这个能力的规则说完整？**

- 能 → 不拆。只有一种用法时甚至不要定义 `scenarios`，调用直接写能力 id。
- 不能 → 拆。每个场景一份扁平规则。

需要拆的典型情况：

| 情况 | 例子（Seedream 5.0 pro） | 场景里怎么写 |
|---|---|---|
| 必填项不同 | 图层拆分必须有 `image`，普通生图不需要 | `input.required: ["image"]` |
| 数量或取值范围不同 | 图层拆分要求恰好 1 张图；`size` 只能用 `1K` / `1.5K` / `2K` | `input.properties` 覆盖 `image`、`size` 的定义 |
| 某些字段在这种用法下禁止 | 图层拆分不能传 `background` | `omit: ["background"]` |
| 有一个“开关”决定用法 | `layer_decomposition: true`、`background: "transparent"` | `fixed: { "layer_decomposition": true }`，调用方不用传 |
| 产出明显不同，调用方要明确选择 | 图层拆分返回底图 + 多层 PNG | 用 `summary` / `when` 讲清楚区别 |

不需要拆的情况：

- **只是某个可选字段传或不传**，其余规则都一样。文生图和图生图通常只差 `image` 传不传；Seedream 5.0 pro 的 `generate` 把文生图、图生图、多图融合合成了一个场景。
- **只是功能叫法不同**，字段规则没有区别。

容易判断错的情况：图生图多一个只有带图才有意义的参数（如参考强度 `strength`）。

- 上游会忽略它，或没带图也接受 → 不拆，在字段的 `description` 里写清楚。
- 上游**明确拒绝**“有 `strength` 没带图” → 这是一条真实约束，不拆就只能写 `if / then`，所以拆出 `#edit`：在那里 `image` 必填、声明 `strength`；`#generate` 里不声明 `strength`。

## 怎么写场景

```jsonc
"input": {                                   // 共享：各场景都有的字段
  "type": "object",
  "required": ["prompt"],
  "properties": {
    "prompt": { "type": "string", "minLength": 1, "description": "提示词" },
    "size": { "type": "string", "pattern": "^(1K|2K|[1-9][0-9]{2,4}x[1-9][0-9]{2,4})$", "description": "…" },
    "background": { "enum": ["opaque"], "default": "opaque" }
  }
},
"scenarios": {
  "generate": {
    "summary": "文生图、图生图（带 image）。",
    "when": "大多数情况用它。要分层结果用 layers。",
    "input": { "properties": { "image": { "type": ["string", "array"], "maxItems": 10, "description": "参考图（可选）" } } },
    "example": { "prompt": "一只橘猫", "size": "1K" }
  },
  "layers": {
    "summary": "把一张图拆成底图和若干透明图层。",
    "when": "需要可编辑的分层结果时用；必须恰好 1 张输入图。",
    "input": {
      "required": ["image"],                 // 替换共享 required：这里 prompt 不再必填
      "properties": {
        "image": { "type": "string", "description": "要拆分的图（恰好 1 张）" },
        "size": { "enum": ["1K", "2K"], "description": "只能用档位" }
      }
    },
    "omit": ["background"],                  // 这个场景里禁止
    "fixed": { "layer_decomposition": true }, // 开关由 SDK 合入
    "example": { "image": "https://example.com/in.png" }
  }
}
```

要点：

- 每个场景都写 `summary`、`when`、`example`。`example` 注册时会被校验，也是 `dry-run` 的缺省输入。
- `fixed` 的键不能和本场景可见的字段重名；需要调用方可选地改它，就不要放进 `fixed`。
- 规则和错误目录可以用 `scenarios: [...]` 限定在某些场景。
- 场景名用小写单词，说用途而不是说模型：`generate`、`edit`、`layers`，不要用 `v4-5-t2i`。
- 拆完用 `npx async-exec describe <目录> --scenario <名称>` 看每个场景合成出来的扁平 Schema 是否符合预期。
