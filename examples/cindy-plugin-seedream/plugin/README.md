# Seedream 异步生成（async-exec 验证）

临时验证插件。用 [async-exec](https://github.com/maoxinxin-xd/async-exec) SDK 的可移植核心和 `cindy-media` driver，
经 Cindy 宿主的媒体直调（`media_request`）调用 Seedream 5 Pro：提交即返回任务号，生成在后台进行，可随时查询状态。

- 使用当前 Cindy 账号的模型额度，网关、凭证、计费由宿主管理；
- 任务保存在插件进程内存里，插件重启后会丢失；
- `debug_media_request` 是诊断用的临时工具，逐次需要确认。
