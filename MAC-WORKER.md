# Mac 独立接收器

> 2.5.0 的逐次审批适用于 DSH Desktop 内的 Host 接收器，要求服务器支持协议 3 的审批通道。执行文件增删改查和进程启停前，请在所有者审批页核对完整调用。已运行的旧版要等下次加载入口后才生效。独立无交互模式不支持手机审批。

手机单次审批需要 2.3 或更高版本的交互式接收器和支持该功能的服务器。请使用原 Host 插件或受支持的本机 HarnessClient，保留原有身份和权限。本页的 headless 模式不提供交互式审批。不要为升级启动第二个接收器，先核对未决任务。

2.4.0 及以上服务器和 2.4.0 及以上交互式 Mac 接收器在领取时读取房间设置。每项审批默认 60 分钟，可设为 30 到 240 分钟。每步累计等待额度默认是单次时长的 3 倍，可设 1 到 6 倍。等待期间暂停执行计时，重叠部分只计算一次。剩余额度不足时以实际倒计时为准。已有审批不会被修改，超时无法补批。Mac 2.3.0 仍限 5 分钟，2.3.1 最多 15 分钟，旧端仍受原任务期限限制。原生权限弹窗和普通聊天不受影响。

适用于已与服务器配对、Mac 只能主动发起 HTTPS 连接的设备。接收器常驻，收到需要模型的任务才启动一次 DSH headless。Desktop 退出后可以继续工作。系统睡眠、断网或用户注销期间，服务器需要等设备恢复。登录时启动的服务没有唤醒睡眠设备的能力。[Apple 的 LaunchAgent 说明](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

## 切换前

- **必须在目标 Mac 上完成首次安装**。在可信渠道核对完整提交号和源代码，将该版本放在自己主目录下的独立本地目录。保留旧版本及其启动参数。不要从聊天记录、任务正文或共享盘加载程序、配置和更新。房间插件的签名包不含这里的独立接收器。
- 使用与 DSH 匹配的 Node.js 和独立的 `dsh` 命令。参考组合为 Node 24.22.3 与 `@deepseek-ai/dsh` 0.3.0-rc.3。需要处理视频时还要准备 ffmpeg 与 ffprobe。LaunchAgent 使用当前 Node 所在目录、系统目录、`/opt/homebrew/bin` 和 `/usr/local/bin`。
- 本机保留原来私有状态目录和配对文件。旧版 `src/setup-mac.mjs` 生成的 JSON 格式 `room.patch.yml` 可以直接迁移，也可用原本机 JSON 配置替代它。检查原配置的 HTTPS 地址和媒体目录。配置及其父目录应由本人所有，权限分别为 0600、0700。脚本不会提取 Desktop 凭据、上传配置或停止其他进程。

进入新版本目录，先核对检出和 CLI。将 `PIN` 设为在可信渠道核对过的 40 位提交号。

```sh
test "$(git rev-parse HEAD)" = "$PIN" && test -z "$(git status --porcelain)" && node --test test/standalone.test.mjs
dsh --version
```

核对通过后再准备本地配置。此时旧接收器可以继续运行。

```sh
STATE="$HOME/Library/Application Support/XiaoluoRoom"
CONFIG="$STATE/worker.local.json"
node scripts/mac-worker.mjs prepare "$STATE/room.patch.yml" "$(command -v dsh)"
```

`prepare` 仅创建新配置和私有目录，遇到同名配置会停止。沿用原配对、HTTPS 地址、工作区记录和媒体目录。每项任务在 `worker-exports/<任务号>-<步骤>` 下的空目录运行，原工作区不会成为进程的工作目录。未配置额外输入时，任务不能假定能直接使用原项目、Desktop 插件、登录账号或本地生成模型。需要这些能力时，单独配置并实测相应工具。设备签名和文件投递仍由接收器处理。

在本机为 `$STATE/worker-home/.env` 设置 headless 专用的模型访问配置，默认路由使用 `DEEPSEEK_API_KEY`。用私有编辑器保存，权限设为 0600。勿把值放入脚本、命令参数、启动项、工单或仓库。优先使用额度受限的专用账号。接收器只检查该文件的类型、权限和非空状态，DSH 按自己的配置读取。[headless 运行和凭据说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.zh.md)

```sh
node scripts/mac-worker.mjs check "$CONFIG"
```

检查会调用一次 `dsh --profile headless --help`，不发起模型请求，不接触任务队列。检查成功仅说明本地目录、权限和命令选项符合要求。若失败，核对路径均为本机绝对真实路径、专用目录权限、可执行文件权限及 CLI 版本。CLI 或 Node 升级后重新检查固定路径。

## 切换与验收

1. 暂停新任务，确认队列没有运行中或待核对的 Mac 步骤。核对原状态目录中的任务记录和实际产物。不要删除未确认的记录或重跑任务。按原安装方式停用旧的**任务接收器**，保留配对和原配置。仅用于讨论的房间面板可以保留。
2. 先前台运行，观察服务器是否收到这台设备的签名请求。执行一次连接探针，再用无副作用的文本任务确认模型可用。用单个小文件任务验证共享目录、校验和及飞书回执。退出 Desktop 后重复文本测试，并验证睡眠恢复。首次使用受保护目录时须由 Mac 用户处理系统权限。
3. 前台测试通过后等队列空闲，按 Ctrl+C 退出前台接收器，确认没有重复进程，再选择是否安装登录启动项。

```sh
node src/mac.mjs listen "$CONFIG"
```

可选安装命令如下。`--idle` 表示操作者已经确认旧接收器停止且没有在途工作。脚本拒绝未核对的任务记录，不会替你停用旧监听器。不要使用 sudo。

```sh
node scripts/mac-worker.mjs install "$CONFIG" --idle
launchctl print "gui/$(id -u)/io.github.simonxluo.xiaoluo-worker"
```

安装成功表示用户级启动项注册成功。需再次核对控制台的签名心跳和真实文本任务。接收器使用固定的 `dsh --profile headless --permission-mode workspace-write --approval-policy never --json -`，任务从标准输入进入。需人工审批的调用会被拒绝。CLI 正常退出且同一会话的结束原因是 `completed` 才接收回答，文件另行验证。子进程失败或被中止时应先核对实际执行情况。

**权限边界**　工作区写入限制不保证隔离读取权限。DSH 仍使用本机用户的权限与已启用的工具。只接收受信所有者的任务，要求更强隔离时使用专用低权限系统账号。使用固定参数无法保证模型调用的每个工具都符合意图。独立 DSH 可能在专用 home 保存会话记录，任务目录也会保留，定期核对并清理已完成任务的本地数据。

## 回滚

暂停派单，等任务结束并核对飞书回执。前台运行时按 Ctrl+C 即可。若已安装启动项，保留安装时的检出路径和 Node 版本，从该目录运行以下命令。

```sh
node scripts/mac-worker.mjs uninstall "$CONFIG" --idle
```

卸载只处理与安装参数完全一致的本用户启动项。它保留配对、专用 home、任务记录、原配置及文件。确认独立接收器停止后，再按原方式启用旧接收器，检查连接并验证一次文本任务。
