<!-- 由 async-exec build 从能力定义生成，请勿手改；改定义后重新运行 async-exec build -->

# video.seedance-2-5

版本 `1` · 状态 `experimental` · 标签 `video` `seedance` `volcengine`

Seedance 2.5（火山方舟，直连官方接口）：文生视频、首帧 / 首尾帧生视频、全模态参考生视频（图片 30 张 / 视频 10 个 / 音频 10 段）、视频编辑与延长。输出 480p / 720p / 1080p / 4k，4–30 秒，可带同步音频。异步任务，通常数分钟完成；按 token 计费（有最低用量）。视频链接 24 小时有效、最多下载 100 次。

## 场景

| 地址 | 说明 | 何时用 | 必填 | 固定值 |
|---|---|---|---|---|
| `video.seedance-2-5#text` | 文生视频：只用提示词。 | 没有任何素材时用。有首帧图用 first_frame；有参考图 / 视频 / 音频用 reference。 | `content` | — |
| `video.seedance-2-5#first_frame` | 首帧生视频：指定 1 张图作为第一帧。 | 要求第一帧严格等于某张图时用。输出宽高比自动跟随首帧图（ratio 固定为 adaptive）。 | `content` | `ratio: "adaptive"` |
| `video.seedance-2-5#first_last_frame` | 首尾帧生视频：指定第一帧和最后一帧。 | 要严格控制开头和结尾画面时用。尾帧宽高比与首帧不一致时会被裁剪适配。 | `content` | `ratio: "adaptive"` |
| `video.seedance-2-5#reference` | 全模态参考生视频：参考图片（≤ 30）、视频（≤ 10）、音频（≤ 10）生成新视频。 | 要参考人物、物体、风格、运镜、音色等生成全新视频时用。改已有视频用 edit，接着已有视频往前 / 往后拍用 extend。 | `content` | `omni_reference_task_type: "reference"` |
| `video.seedance-2-5#edit` | 视频编辑：替换主体、增删对象、局部重绘、改音频等，输出与原视频同宽高比、同时长。 | 修改已有视频时用。提示词要写明编辑意图（编辑 / 增加 / 删除 / 修改 / 替换 / 改成），并用 @视频1 指明要编辑的视频。 | `content` | `omni_reference_task_type: "edit"` `ratio: "adaptive"` `duration: -1` |
| `video.seedance-2-5#extend` | 视频延长：在已有视频之前或之后续写，输出宽高比跟随原视频。 | 把已有视频往前或往后延长时用。提示词要写明延长意图（向前 / 向后延长、延续、续写），并用 @视频1 指明要延长的视频。 | `content` | `omni_reference_task_type: "extend"` `ratio: "adaptive"` |

### text

文生视频：只用提示词。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `resolution` | enum: "480p" \| "720p" \| "1080p" \| "4k" |  | 分辨率，缺省 720p。可选 480p / 720p / 1080p / 4k。 |
| `ratio` | enum: "21:9" \| "16:9" \| "4:3" \| "1:1" \| "3:4" \| "9:16" \| "adaptive" |  | 宽高比，缺省 adaptive（按提示词和素材自动选）。 |
| `duration` | enum: -1 \| 4 \| 5 \| 6 \| 7 \| 8 \| 9 \| 10 \| 11 \| 12 \| 13 \| 14 \| 15 \| 16 \| 17 \| 18 \| 19 \| 20 \| 21 \| 22 \| 23 \| 24 \| 25 \| 26 \| 27 \| 28 \| 29 \| 30 |  | 时长（秒）：4–30，或 -1 由模型在有效范围内自动选择（缺省 -1）。按时长计费。 |
| `generate_audio` | boolean |  | 是否生成与画面同步的声音（人声、音效、背景音乐），缺省 true。对白放在双引号里效果更好。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印，缺省 false。 |
| `output_format` | enum: "mp4" \| "mov" |  | 输出格式，缺省 mp4。mov（yuv444p + PCM）色彩保真更好，适合后期；部分播放器不支持。 |
| `return_last_frame` | boolean |  | 是否返回尾帧图（jpeg），用于把多段视频首尾相接。 |
| `priority` | integer |  | 同一接入点内的排队优先级 0–9，越大越先执行，缺省 0。 |
| `safety_identifier` | string |  | 终端用户的固定标识（建议哈希后的用户 ID），用于平台安全检测。 |
| `content` | array | 是 | 恰好 1 个文本元素。 |

示例：

```json
{
  "content": [
    {
      "type": "text",
      "text": "小猫对着镜头打哈欠，午后阳光，电影感"
    }
  ],
  "ratio": "16:9",
  "duration": 5
}
```

### first_frame

首帧生视频：指定 1 张图作为第一帧。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `resolution` | enum: "480p" \| "720p" \| "1080p" \| "4k" |  | 分辨率，缺省 720p。可选 480p / 720p / 1080p / 4k。 |
| `duration` | enum: -1 \| 4 \| 5 \| 6 \| 7 \| 8 \| 9 \| 10 \| 11 \| 12 \| 13 \| 14 \| 15 \| 16 \| 17 \| 18 \| 19 \| 20 \| 21 \| 22 \| 23 \| 24 \| 25 \| 26 \| 27 \| 28 \| 29 \| 30 |  | 时长（秒）：4–30，或 -1 由模型在有效范围内自动选择（缺省 -1）。按时长计费。 |
| `generate_audio` | boolean |  | 是否生成与画面同步的声音（人声、音效、背景音乐），缺省 true。对白放在双引号里效果更好。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印，缺省 false。 |
| `output_format` | enum: "mp4" \| "mov" |  | 输出格式，缺省 mp4。mov（yuv444p + PCM）色彩保真更好，适合后期；部分播放器不支持。 |
| `return_last_frame` | boolean |  | 是否返回尾帧图（jpeg），用于把多段视频首尾相接。 |
| `priority` | integer |  | 同一接入点内的排队优先级 0–9，越大越先执行，缺省 0。 |
| `safety_identifier` | string |  | 终端用户的固定标识（建议哈希后的用户 ID），用于平台安全检测。 |
| `content` | array | 是 | 1 张 role=first_frame 的图片，加可选的 1 个文本提示词。 |

检查：

- `count` `content`：first-frame images 1–1 个
- `count` `content`：text prompts 0–1 个

示例：

```json
{
  "content": [
    {
      "type": "text",
      "text": "镜头缓缓推进，人物回头微笑"
    },
    {
      "type": "image_url",
      "image_url": {
        "url": "https://example.com/first.png"
      },
      "role": "first_frame"
    }
  ],
  "duration": 5
}
```

### first_last_frame

首尾帧生视频：指定第一帧和最后一帧。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `resolution` | enum: "480p" \| "720p" \| "1080p" \| "4k" |  | 分辨率，缺省 720p。可选 480p / 720p / 1080p / 4k。 |
| `duration` | enum: -1 \| 4 \| 5 \| 6 \| 7 \| 8 \| 9 \| 10 \| 11 \| 12 \| 13 \| 14 \| 15 \| 16 \| 17 \| 18 \| 19 \| 20 \| 21 \| 22 \| 23 \| 24 \| 25 \| 26 \| 27 \| 28 \| 29 \| 30 |  | 时长（秒）：4–30，或 -1 由模型在有效范围内自动选择（缺省 -1）。按时长计费。 |
| `generate_audio` | boolean |  | 是否生成与画面同步的声音（人声、音效、背景音乐），缺省 true。对白放在双引号里效果更好。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印，缺省 false。 |
| `output_format` | enum: "mp4" \| "mov" |  | 输出格式，缺省 mp4。mov（yuv444p + PCM）色彩保真更好，适合后期；部分播放器不支持。 |
| `return_last_frame` | boolean |  | 是否返回尾帧图（jpeg），用于把多段视频首尾相接。 |
| `priority` | integer |  | 同一接入点内的排队优先级 0–9，越大越先执行，缺省 0。 |
| `safety_identifier` | string |  | 终端用户的固定标识（建议哈希后的用户 ID），用于平台安全检测。 |
| `content` | array | 是 | 1 张 role=first_frame、1 张 role=last_frame 的图片，加可选的 1 个文本提示词。 |

检查：

- `count` `content`：first-frame images 1–1 个
- `count` `content`：last-frame images 1–1 个
- `count` `content`：text prompts 0–1 个

示例：

```json
{
  "content": [
    {
      "type": "text",
      "text": "花苞缓缓绽放成盛开的花"
    },
    {
      "type": "image_url",
      "image_url": {
        "url": "https://example.com/bud.png"
      },
      "role": "first_frame"
    },
    {
      "type": "image_url",
      "image_url": {
        "url": "https://example.com/bloom.png"
      },
      "role": "last_frame"
    }
  ]
}
```

### reference

全模态参考生视频：参考图片（≤ 30）、视频（≤ 10）、音频（≤ 10）生成新视频。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `resolution` | enum: "480p" \| "720p" \| "1080p" \| "4k" |  | 分辨率，缺省 720p。可选 480p / 720p / 1080p / 4k。 |
| `ratio` | enum: "21:9" \| "16:9" \| "4:3" \| "1:1" \| "3:4" \| "9:16" \| "adaptive" |  | 宽高比，缺省 adaptive（按提示词和素材自动选）。 |
| `duration` | enum: -1 \| 4 \| 5 \| 6 \| 7 \| 8 \| 9 \| 10 \| 11 \| 12 \| 13 \| 14 \| 15 \| 16 \| 17 \| 18 \| 19 \| 20 \| 21 \| 22 \| 23 \| 24 \| 25 \| 26 \| 27 \| 28 \| 29 \| 30 |  | 时长（秒）：4–30，或 -1 由模型在有效范围内自动选择（缺省 -1）。按时长计费。 |
| `generate_audio` | boolean |  | 是否生成与画面同步的声音（人声、音效、背景音乐），缺省 true。对白放在双引号里效果更好。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印，缺省 false。 |
| `output_format` | enum: "mp4" \| "mov" |  | 输出格式，缺省 mp4。mov（yuv444p + PCM）色彩保真更好，适合后期；部分播放器不支持。 |
| `return_last_frame` | boolean |  | 是否返回尾帧图（jpeg），用于把多段视频首尾相接。 |
| `priority` | integer |  | 同一接入点内的排队优先级 0–9，越大越先执行，缺省 0。 |
| `safety_identifier` | string |  | 终端用户的固定标识（建议哈希后的用户 ID），用于平台安全检测。 |
| `content` | array | 是 | 参考素材（role 分别为 reference_image / reference_video / reference_audio）加可选的 1 个文本提示词；至少 1 个素材。 |

检查：

- `count` `content`：reference media 1–∞ 个
- `count` `content`：text prompts 0–1 个
- `count` `content`：reference images 0–30 个
- `count` `content`：reference videos 0–10 个
- `count` `content`：reference audios 0–10 个

示例：

```json
{
  "content": [
    {
      "type": "text",
      "text": "@图片1 里的小狗在海边奔跑，参考 @视频1 的运镜"
    },
    {
      "type": "image_url",
      "image_url": {
        "url": "https://example.com/dog.png"
      },
      "role": "reference_image"
    },
    {
      "type": "video_url",
      "video_url": {
        "url": "https://example.com/camera.mp4"
      },
      "role": "reference_video"
    }
  ],
  "ratio": "16:9",
  "duration": 10
}
```

### edit

视频编辑：替换主体、增删对象、局部重绘、改音频等，输出与原视频同宽高比、同时长。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `resolution` | enum: "480p" \| "720p" \| "1080p" \| "4k" |  | 分辨率，缺省 720p。可选 480p / 720p / 1080p / 4k。 |
| `generate_audio` | boolean |  | 是否生成与画面同步的声音（人声、音效、背景音乐），缺省 true。对白放在双引号里效果更好。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印，缺省 false。 |
| `output_format` | enum: "mp4" \| "mov" |  | 输出格式，缺省 mp4。mov（yuv444p + PCM）色彩保真更好，适合后期；部分播放器不支持。 |
| `return_last_frame` | boolean |  | 是否返回尾帧图（jpeg），用于把多段视频首尾相接。 |
| `priority` | integer |  | 同一接入点内的排队优先级 0–9，越大越先执行，缺省 0。 |
| `safety_identifier` | string |  | 终端用户的固定标识（建议哈希后的用户 ID），用于平台安全检测。 |
| `content` | array | 是 | 1 个文本提示词（写明编辑意图）+ 至少 1 个 role=reference_video 的待编辑视频（4–30 秒），可再加参考图片 / 音频。 |

检查：

- `count` `content`：text prompts 1–1 个
- `count` `content`：reference videos 1–10 个
- `count` `content`：reference images 0–30 个
- `count` `content`：reference videos 0–10 个
- `count` `content`：reference audios 0–10 个

示例：

```json
{
  "content": [
    {
      "type": "text",
      "text": "把 @视频1 里的人物衣服改成红色"
    },
    {
      "type": "video_url",
      "video_url": {
        "url": "https://example.com/source.mp4"
      },
      "role": "reference_video"
    }
  ]
}
```

### extend

视频延长：在已有视频之前或之后续写，输出宽高比跟随原视频。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `resolution` | enum: "480p" \| "720p" \| "1080p" \| "4k" |  | 分辨率，缺省 720p。可选 480p / 720p / 1080p / 4k。 |
| `duration` | enum: -1 \| 4 \| 5 \| 6 \| 7 \| 8 \| 9 \| 10 \| 11 \| 12 \| 13 \| 14 \| 15 \| 16 \| 17 \| 18 \| 19 \| 20 \| 21 \| 22 \| 23 \| 24 \| 25 \| 26 \| 27 \| 28 \| 29 \| 30 |  | 时长（秒）：4–30，或 -1 由模型在有效范围内自动选择（缺省 -1）。按时长计费。 |
| `generate_audio` | boolean |  | 是否生成与画面同步的声音（人声、音效、背景音乐），缺省 true。对白放在双引号里效果更好。 |
| `watermark` | boolean |  | 是否在右下角加“AI 生成”水印，缺省 false。 |
| `output_format` | enum: "mp4" \| "mov" |  | 输出格式，缺省 mp4。mov（yuv444p + PCM）色彩保真更好，适合后期；部分播放器不支持。 |
| `return_last_frame` | boolean |  | 是否返回尾帧图（jpeg），用于把多段视频首尾相接。 |
| `priority` | integer |  | 同一接入点内的排队优先级 0–9，越大越先执行，缺省 0。 |
| `safety_identifier` | string |  | 终端用户的固定标识（建议哈希后的用户 ID），用于平台安全检测。 |
| `content` | array | 是 | 1 个文本提示词（写明延长意图）+ 至少 1 个 role=reference_video 的待延长视频，可再加参考图片 / 音频。 |

检查：

- `count` `content`：text prompts 1–1 个
- `count` `content`：reference videos 1–10 个
- `count` `content`：reference images 0–30 个
- `count` `content`：reference videos 0–10 个
- `count` `content`：reference audios 0–10 个

示例：

```json
{
  "content": [
    {
      "type": "text",
      "text": "向后延长 @视频1，镜头跟随人物走出房间"
    },
    {
      "type": "video_url",
      "video_url": {
        "url": "https://example.com/source.mp4"
      },
      "role": "reference_video"
    }
  ],
  "duration": 8
}
```

## 密钥

值永远不在定义里，只在发请求时从 SecretProvider 取。

| 名称 | 必填 | 说明 |
|---|---|---|
| `ARK_API_KEY` | 是 | 火山方舟 API Key：方舟控制台 → API Key 管理。账号需先开通该模型（余额 > 200 元或有资源包）。 |

## 部署配置

| 名称 | 类型 | 缺省 | 说明 |
|---|---|---|---|
| `BASE_URL` | string | `https://ark.cn-beijing.volces.com/api/v3` | 方舟 API 的 base URL（含 /api/v3，不带结尾斜杠）。走网关或其他地域时覆盖。 |

## 规则

| 规则 | 范围 | 谁保证 | 验证 |
|---|---|---|---|
| 文生、首帧、首尾帧、全模态参考是互斥的几种用法，不能混用（官方：3 种互斥场景）：所以各自是一个场景，content 里允许的 role 各不相同。 | 全部 | SDK（提交时校验） |  |
| 首帧 / 首尾帧、视频编辑、视频延长只支持 ratio=adaptive，编辑还要求 duration=-1：这些场景里由 SDK 固定传入，调用方不能改。官方：不满足会异步报错 InvalidParameter.TaskTypeConstraint。 | 场景 first_frame、first_last_frame、edit、extend | SDK（提交时校验） |  |
| 参考素材上限：图片 30 张、视频 10 个、音频 10 段；分辨率只有 480p / 720p / 1080p / 4k。 | 字段 content、resolution | SDK（提交时校验） |  |
| edit / extend 场景里显式传 omni_reference_task_type，参数不合法时提交即报错（同步），而不是排队后才失败；但模型仍会按提示词判断任务类型，提示词没写明编辑 / 延长意图时会异步报错 InvalidParameter.TaskTypeMismatch。 | 场景 edit、extend | 上游（可能计费） |  |
| 视频编辑的待编辑视频必须 4–30 秒；参考视频、参考音频各自合计不超过 30 秒。SDK 不检查媒体时长，只有上游会拦。 | 字段 content | 上游（可能计费） |  |
| 不支持直接上传含真人人脸的参考图 / 视频（会被拒：…PrivacyInformation）。可用本账号 30 天内由 Seedance 2.x 生成的含人脸视频、平台预置虚拟人像（asset://）或已授权的真人素材。 | 全部 | 上游（可能计费） |  |
| 取消只对排队中（queued）的任务有效；运行中的任务无法取消，会继续执行并计费。 | 全部 | 上游（可能计费） |  |
| 首帧图片的 role 在官方接口里可以不填，这里要求显式写 role=first_frame，避免和参考图混淆。 | 场景 first_frame | SDK（提交时校验） |  |
| 暂未纳入：样片模式（draft）、联网搜索工具（tools）、回调（callback_url）、自定义任务超时（execution_expires_after）。需要时作为新字段或新场景加入。 | 全部 | 仅说明 |  |

## 错误目录

错误目录只做说明，不改变错误码、状态与重试逻辑。按声明顺序匹配，第一个命中的生效。

| id | 匹配 | 范围 | 建议动作 | 说明 |
|---|---|---|---|---|
| `real-person` | contains "PrivacyInformation" | 全部 | `fix_input` | 参考图或视频里可能有真人人脸，平台不接受。换成本账号 30 天内由 Seedance 生成的人像视频、预置虚拟人像（asset://），或已授权的真人素材。 |
| `sensitive-content` | contains "SensitiveContentDetected" | 全部 | `fix_input` | 输入或生成内容未通过内容安全审核（错误码里的 Input/Output 指出是输入还是输出）。修改提示词或素材后重试。 |
| `task-type-constraint` | contains "TaskTypeConstraint" | 全部 | `fix_input` | 参数与模型判定的任务类型不兼容：首帧 / 首尾帧、编辑、延长只支持 ratio=adaptive，编辑还要求 duration=-1、待编辑视频 4–30 秒。按报错里的 Issues 修改。 |
| `task-type-mismatch` | contains "TaskTypeMismatch" | 全部 | `fix_input` | 模型按提示词判定的任务类型与所选场景不一致：编辑要写“修改 / 替换 / 删除 / 增加”等编辑意图，延长要写“向前 / 向后延长、续写”，并用 @视频1 指明目标视频。 |
| `model-not-open` | contains "ModelNotOpen" | 全部 | `ask_user` 不要重提 | 当前账号还没开通该模型：到方舟控制台开通管理开通（Seedance 2.5 系列要求余额 > 200 元或购买资源包）。 |
| `account-overdue` | contains "AccountOverdueError" | 全部 | `ask_user` 不要重提 | 账号欠费，到火山引擎费用中心充值后再试。 |
| `rate-limited` | status 429 | 全部 | `wait` | 触发方舟限流（RPM / TPM）。SDK 已按 Retry-After 退避，仍失败请稍后再试或申请提高配额。 |
| `auth` | status 401/403 | 全部 | `ask_user` | API Key 无效或没有权限：检查 ARK_API_KEY，确认 Key 与模型属于同一账号和地域。 |
| `outcome-unknown` | status 500/502/503/504 | 全部 |  | 结果不明：任务可能已经创建并会计费。不要重新提交；到方舟控制台按时间查找任务，确认后用 resolve() 给结论（有任务就 track 接上）。 |

## 自定义字段（`x-`）

由开发者自行定义，SDK 原样保留、不解释。

- `x-billing`：`{"paid":true,"unit":"token","notes":["usage.completion_tokens 即计费 token；有最低用量，不足按最低用量计","取消只对排队中的任务有效"]}`
- `x-model`：`"doubao-seedance-2-5-260628"`
