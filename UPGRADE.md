# Room 升级与回退

签名协议 3 要求 2.x 接收器至少为 **2.17.1**，以便本机拦截本步已拒绝的重复操作。首次安装见[接入步骤](docs/first-task.md)。

## 已安装站点

1. 用 `/协作 版本` 查两端版本，在本机核对加载路径。暂停派单，等任务、审批和投递回执齐备。在线备份 SQLite，保留配对、配置、执行记录及旧程序。
2. 仅首次迁入内嵌会议时需[停写并转换历史](docs/migration.md)。
3. 沿用原安装方式。启用签名更新器的站点先由当前服务器下发接收器，核对 Mac 回执后再切换服务器、控制台和会议面板。失联时改在 Mac 本机安装。验收两端后再派单。

### DSH 市场安装

用 DSH 管理器更新组合包，核对仓库、完整提交和 `plugin` 子目录。未启用热重载时重启。手工绝对路径及控制台集成需另行更新。已有独立接收器时[仅启用会议面板](plugin/README.md)，避免重复监听。[无界面接收器另有步骤](MAC-WORKER.md)。

### 已配对的独立 Desktop 接收器

在 Mac 上用运行 Desktop 的账号，准备 Node.js 24.13+ 和 GitHub CLI。将同一正式 Release 的 `install.sh` 和 `room-desktop.tar.gz` 放入私有目录，`SHA` 设为独立核实的 40 位提交号。脚本验证失败即停止。

```sh
gh attestation verify install.sh -R simonxluo/xiaoluo-room \
  --source-ref refs/heads/main --source-digest "$SHA" \
  --signer-workflow simonxluo/xiaoluo-room/.github/workflows/room.yml \
  --deny-self-hosted-runners &&
ARCHIVE="$PWD/room-desktop.tar.gz"
```

正式版脚本用内置 SHA-256 验包后解压，源码版另下载校验清单。

| 用途 | 本机命令与条件 |
|---|---|
| 直接升级 | 空闲时运行 `bash install.sh --archive "$ARCHIVE"`。省略归档参数可在线下载 |
| 任务结束后升级 | 核对授权，将 `JOB` 设为执行中第 0 步任务的 32 位编号。运行 `bash install.sh --archive "$ARCHIVE" --after-job "$JOB"`。监护进程确认备份后让原任务正常回报 |
| 注册更新器 | 仅默认 `~/.dsh`，须本人在本机执行 `bash install.sh --archive "$ARCHIVE" --enable-manager`。将输出的 `Manager path` 记为 `MANAGER`，此时不切换接收器 |

**控制台更新**需用户登录、设备唤醒，LaunchAgent 每 60 秒检查一次。所有者核对设备、版本变化、摘要和上次记录后确认。申请等待期 30 分钟，期间可撤销。更新器用固定公钥验签，核对大小、摘要、包名、版本和提交，拒绝降级。切换期间暂停 Mac 接单。

保留更新器原目录和 Node 路径。无待处理升级时可用原 Node 执行 `node "$MANAGER" --disable-manager`。重新配对、变更 HTTPS 地址或信任根后须重新核验并启用。

**切换与恢复**时请保留 `${DSH_HOME:-$HOME/.dsh}/xiaoluo-releases/v版本.随机后缀` 安装目录。其下 `backup-*` 含私有配置，不要上传。

- 任务及待交付记录清空约 8 秒后，安装器只换入口 ID 和模块路径。手动安装最多等约 6 分钟，更新器约 20 秒。繁忙或配置有变时勿强制覆盖。
- 切换约 105 秒仍未确认，空闲且入口未变时尝试恢复。查终端输出或 `--after-job` 的 `upgrade.log`，`restored` 表示已还原。中断或失联先查入口与回执，勿自动重试。必要时在空闲、无并发编辑时将 `backup-*/cordis.patch.yml` 恢复到 `profiles/desktop`，保留新配对及任务数据。

### 本地管理的源码插件

先核验新版 `plugin/update-room.mjs`，替换插件目录外的私有副本。准备支持来源证明的 GitHub CLI，将 `DIR` 设为本机私有绝对路径，`SHA` 设为核实的主分支 40 位提交号。在副本目录运行以下命令。

```sh
node update-room.mjs stage "$DIR" "$SHA"
node update-room.mjs activate "$DIR" "$SHA"
```

`stage` 核验构建证明及归档路径，禁用安装脚本，记录含依赖的文件摘要。首次 `activate` 只建 `$DIR/current`。空闲时将插件指向该链接，重载时重新解析路径。只启用一个 Host，保留旧版和校验记录。

后续切换需自备仅本人可写的可执行文件 `$DIR/control`，接收动作和完整 SHA。成功时正常退出并输出 `ok`。

- `idle` 检查任务及发送，忙时输出 `busy` 延后。
- `restart` 只重载本实例。
- `health` 核对版本、地址、角色、监听和主服务。重载或检查失败会尝试恢复旧链接并重新验收。

断电后核对链接、Host 和升级进程再清理 `.updating` 锁。仅明确授信主分支时可用 `node update-room.mjs auto "$DIR"` 更新到最新构建。脚本不设定时器。

### 验收和服务器回退

即使返回 `verified`，也要核对实际版本、配对、执行器和持续心跳。控制台升级另查更新器回执。从服务器发起一次不调用模型的连接检查，核对共享目录写入和探针回执。检查会议身份、最新消息及重连。超时先查回执，勿重复发送。

回退到不识别私聊接力的版本前，暂停派单，核清执行和投递。用现版本运行 `node scripts/check-rollback.mjs /path/to/tasks.sqlite`。只读检查失败即停止，先核对并结束所有未完接力单，包括已暂停、过期或执行不明的任务。按[回退说明](docs/migration.md#失败时)核对表结构，保留现库、回执和去重记录，勿用旧快照覆盖。

## 发布者

1. 在仓库根目录用 Node.js 24.13+ 和 npm。改 `plugin/src/runtime.config.json` 版本，运行 `node scripts/sync-version.mjs --write` 和 `bash scripts/check-room.sh`。可选 MySQL 同步另用隔离实例验证。
2. 推送主分支，待测试、构建证明和正式 Release 完成。在该源码提交上运行 `node scripts/market.mjs`，单独提交并推送 `market/index.json`，勿更改已发布版本的指向。在[收录申请](https://github.com/polang233/dsh-plugin-index/issues/1178)提供版本、完整 SHA、目录和验证结果。
3. 控制台更新另需本机运行 `node scripts/publish-desktop.mjs /私有输出目录`，用 GitHub CLI 核验市场提交、正式标签、主分支工作流和构建证明。Ed25519 私钥 `~/.config/xiaoluo-room-publisher/release.pem` 只留维护者本机。
4. 在服务器 `host({releaseRoot,...})` 指定目录先将 `room-desktop.tar.gz` 按清单摘要存为 `<sha256>.tgz`，再原子替换 `current.json`。仅向所有者展示 `preferences().versions`，同源和 CSRF 校验后单独调用 `requestUpdate`。发布或聊天均不触发安装。
