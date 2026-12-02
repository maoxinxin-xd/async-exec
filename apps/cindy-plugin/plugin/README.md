# Seedream 5 Pro（async-exec）

经 Cindy 宿主的媒体直调（`media_request`）调用 Seedream 5 Pro：文生图、图生图、多图融合。提交即返回任务号，生成在后台进行，可随时查询状态。

- 使用当前 Cindy 账号的模型额度，网关、凭证、计费由宿主管理；
- 参数在本地严格校验，不合法的请求不会发出、不会计费；
- 文生图约 20 秒，带参考图约 1 分钟；图片链接 24 小时有效；
- 任务保存在插件内存里，插件重启后会丢失。

源码：[async-exec / apps/cindy-plugin](https://github.com/maoxinxin-xd/async-exec/tree/main/apps/cindy-plugin)
