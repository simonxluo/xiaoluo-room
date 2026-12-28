# 从空白环境到第一条 Mac 回执

下面走一条路径。服务器运行一个 DSH Web 调度器，Mac 用 DSH Desktop 组合插件接单，两端共享专用交付目录。已有独立接收器请先阅读[迁移说明](../plugin/README.md)，不要再启动一个。

## 1. 让服务器能接到真实事件

按[服务器接入](../DEPLOY.md)实现可信桥接。使用本地 SQLite，提供可从 Mac 访问的 HTTPS 地址、设备接口、所有者登录以及原始飞书事件。将 `origin()` 绑定到当前私聊、会话和工作区。按[配置说明](../CONFIG.md#会话绑定与等待时间)决定是否开启自然语言路由。

先在本人私聊发 `/协作 状态`。能收到状态回复说明事件已接入。此时未配对是正常的。没有回复时先检查飞书事件和桥接日志。

## 2. 在 Mac 生成配对信息

使用 Node.js 24.13+，在 Mac 本地检出已核验的仓库版本，准备可读写的共享媒体目录和已注册的工作区。Desktop 需要兼容的 `@xmanrui/dsh-im`。处理视频还需 ffmpeg 和 ffprobe。

从源码根目录运行以下命令。将前三个参数替换成自己的地址和目录。第四个参数明确指向 Desktop 中的 IM 插件，省略时旧脚本会查找 Web profile。

```sh
node plugin/src/setup-mac.mjs https://console.example.org/xiaoluo/ \
  /Volumes/agent/room-media /Volumes/agent/project \
  "${DSH_HOME:-$HOME/.dsh}/profiles/desktop/node_modules/@xmanrui/dsh-im"
```

将**公钥**交给服务器所有者控制台，核对两边显示的指纹。私钥和 `room.patch.yml` 留在本机。按[组合插件说明](../plugin/README.md)安装一次，设置 `role=mac` 和 `execution=mac`。组合插件会读取配对文件，无需再执行旧版终端提示的 `--patch` 启动步骤。

## 3. 分开验证连接与执行

1. 在控制台点「检查连接」。确认接收器版本和执行器就绪。连接检查不运行模型。
2. 发送 `/协作 mac 只读检查本机系统版本，回复版本号`。记下保存回执的编号，核对最终结果来自 Mac。
3. 再让 Mac 返回一个专用测试目录中的小文件。核对文件内容和收件私聊。文字任务成功无法验证共享目录权限。

若长期没有进度，先按编号查看[任务状态](usage.md)。遇到「结果待核对」时保留原任务，检查本地日志和成品，避免重复运行。

## 已有其他安装方式

- 旧 Web 宿主可在原启动命令的 profile 参数后追加 `--patch "$HOME/Library/Application Support/XiaoluoRoom/room.patch.yml"`。移除此参数可停用该入口。
- 已配对的独立 Desktop 接收器按[升级与回退](../UPGRADE.md)核验构建和备份。会议插件、接收器与独立更新器可以分别有自己的版本。
- 只使用 DSH CLI 的设备参考[无界面接收器](../MAC-WORKER.md)，不假定有浏览器登录态、桌面工具或原工作区权限。
