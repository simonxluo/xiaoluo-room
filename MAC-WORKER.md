# Mac 独立接收器（可选）

已配对的 Mac 退出 Desktop 后仍可通过 HTTPS 接单，按需启动 DSH headless。睡眠、断网或注销会中断服务。**无界面模式会拒绝需人工审批的操作。** 需要手机审批请继续用交互式接收器。

## 准备本机环境

在目标 Mac 保留旧接收器、启动参数和配对。准备 Node.js 24.13+、独立 `dsh` 和 GitHub CLI。视频任务另需 ffmpeg、ffprobe。启动项使用 Node 目录、系统目录、`/opt/homebrew/bin` 和 `/usr/local/bin`。

从主分支成功构建的 `room-worker` 构件取出 `room-worker.tar.gz`。在本人主目录下的空白私有目录运行，`PIN` 设为独立核实的 40 位提交号。

```sh
gh attestation verify room-worker.tar.gz -R simonxluo/xiaoluo-room \
  --source-ref refs/heads/main --source-digest "$PIN" \
  --signer-workflow simonxluo/xiaoluo-room/.github/workflows/room.yml \
  --deny-self-hosted-runners &&
tar -xzf room-worker.tar.gz &&
cd xiaoluo-room &&
dsh --version
```

任一步失败即停止。启动项要求真实的 `src/mac.mjs` 路径，请用解包目录。仅源码检出可另跑 `test "$(git rev-parse HEAD)" = "$PIN" && test -z "$(git status --porcelain)" && node --test test/standalone.test.mjs`。

## 沿用配对

`STATE` 指向原状态目录。可用 JSON 格式的 `room.patch.yml`（入口 `xiaoluo-room`）或原本机 JSON 配置。核对 HTTPS 地址、工作区和媒体目录。状态、配置和程序用本机真实绝对路径。私有目录设为 0700，配置和 `device.pem` 设为 0600，均归本人所有。

```sh
STATE="$HOME/Library/Application Support/XiaoluoRoom"
CONFIG="$STATE/worker.local.json"
node scripts/mac-worker.mjs prepare "$STATE/room.patch.yml" "$(command -v dsh)"
```

`prepare` 只建目录和配置，重名即停。无界面接收器使用独立的 `worker-home`，不继承 Desktop 的模型设置。在本地配置相同的 DSH 提供方和模型，按该提供方要求填写 `$STATE/worker-home/.env`。密钥勿写入命令、启动项或仓库。

```sh
chmod 600 "$STATE/worker-home/.env"
node scripts/mac-worker.mjs check "$CONFIG"
```

检查只核对路径、权限、非空凭据文件和 `dsh --profile headless --help` 的选项。更换 Node 或 CLI 后重新核对固定路径。

## 切换与验收

1. 暂停派单，核对队列、本机记录、产物和投递回执。等 Mac 步骤结束再停用旧接收器。保留未确认记录，避免重跑。
2. 前台运行 `node src/mac.mjs listen "$CONFIG"`。核对签名心跳和连接探针，用文本任务验证模型，用小文件核对共享目录、校验和及飞书回执。由本机用户处理系统权限。退出 Desktop、睡眠恢复后再测。
3. 如需登录启动，空闲后按 Ctrl+C 停止前台接收器。确认无其他监听或在途工作再传 `--idle`。脚本拒绝未核对的任务记录，不代停旧进程。勿用 sudo。

```sh
node scripts/mac-worker.mjs install "$CONFIG" --idle
launchctl print "gui/$(id -u)/io.github.simonxluo.xiaoluo-worker"
```

注册后复测心跳和文本任务。每步在空目录 `worker-exports/<任务号>-<步骤>` 运行。接收器通过标准输入将任务交给 `dsh --profile headless --permission-mode workspace-write --approval-policy never --json -`。正常退出、同一会话以 `completed` 结束才接收回答，文件另验。异常中断先核对执行结果。

工作区写入限制不隔离读取权限。只接收可信所有者的任务，必要时用低权限系统账号。原项目、Desktop 插件和登录态均需另行验证。定期清理已核实的本机会话和任务目录。

## 回退

暂停派单，等任务结束并核实投递。前台按 Ctrl+C 停止。卸载启动项须沿用安装时的 Node、解包目录和配置路径。

```sh
node scripts/mac-worker.mjs uninstall "$CONFIG" --idle
```

卸载只移除参数匹配的本用户启动项，保留配对、配置、专用目录、记录和文件。确认已停止再启用旧版，重测连接和文本任务。
