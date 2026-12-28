# Room 配置

## 协作查询和恢复

[查询词表](plugin/src/facts.config.json) 定义设备别名、消息和进度查询。只读问法匹配完整语句，不把查询补成执行指令。[运行配置](plugin/src/runtime.config.json) 的 `facts` 段统一管理单页任务数、摘录长度、会议窗口、回复匹配时效、显示时区、查询超时和快照有效期，以及单步跟踪的工具数、压缩段数上限。服务器端的 `macWakeNames` 应覆盖 Mac 会议插件配置的点名别名。按编号查询不依赖别名。首次连接和重新连接只同步最近 100 条会议消息，在线期间按游标连续分页。`facts.contextTtlMs` 控制相邻消息间公开网页的续接期限，默认十分钟。`facts.inboundMaxAgeMs` 单独限制原始事件时间，默认五分钟。达到记录上限后不再自动推断操作成功。配置随版本加载，无需新增后台进程。

## 私聊接力

接力要求本人在已绑定私聊中单独指定顺序、两端支持接力、Mac Host 近期轮询且就绪，并且 `handoffs` 大于零。协议门槛见 [protocol.config.json](plugin/src/protocol.config.json)。仅对这条新单保留一次交接。目标两端可见，交接摘要受 `facts.summaryChars` 限制，不能附加文件、路径或审批。第二端仍需在本机核对，最后可按原有流程交付成品。换会话或工作区后不把原任务交给新会话。原有任务、审批额度和控制台单的交接预算继续沿用原记录。

## 房间设置

在所有者控制台的「房间设置」中保存后生效。任务数、并发数、每分钟提交量、审批窗口、领取等待、长轮询、离线判断、历史条数、会议和媒体等设置的默认值和范围见 [room.config.json](plugin/src/room.config.json)。运行中的任务保留已确定的截止时间，已开始的审批保留原窗口。

每个持久化队列各有一份私有文件。队列为 `tasks.sqlite` 时，同目录文件名为 `tasks.sqlite.room.json`，权限 0600。文件包含格式号、所有者指纹、修订号和配置值。内存队列不写文件。首次启动读取已有 SQLite 设置，之后在校验修订号的同一写事务中更新兼容记录，并在同一目录写入临时文件、同步、原子更名。仅在启动和保存时读取磁盘。

备份与恢复时把两份文件作为一组，SQLite 使用在线备份。崩溃后若仅文件或数据库写入了较新的设置，重启时校验后采用较高修订号并补齐另一份。两种存储无法保证跨文件原子提交。若二者同号异值、格式损坏、所有者不匹配或权限不安全，拒绝加载。停止写入，核对同一所有者的可信备份后一起恢复。日常使用控制台保存以避免修订冲突。

## 会话绑定与等待时间

在[宿主接入示例](DEPLOY.md)上补充两处设置。

1. 给 `host()` 或桥接服务的 `options()` 返回值添加同步回调 `origin: () => ({chat, session, workspace})`。每次从可信 IM 适配器读取当前私聊 ID、DSH 会话 ID 和工作区标识。三项均为字符串，前两项不能为空。不要从消息正文、模型参数或会议提醒中取值。
2. 由宿主对已验签的本人私聊原始事件调用一次 `command(event, {...options, natural: true})`，保留所有者、私聊和指令权限校验。返回 `true` 即停止处理，返回 `false` 才交给原 IM 会话。开启房间的 `naturalMac`（默认开启）。媒体识别另由 `naturalMedia` 和宿主的 `mediaGoal` 控制。

绑定变化会阻止原任务被新会话领取或接收结果。查看旧任务时切回原会话和工作区。自定义飞书发送器要在发送前复查传入的 `valid()` 和 `needed()` 回调（如有）。

| 房间设置 | 默认与范围 | 作用 |
|---|---|---|
| `compareWaitSeconds` | 60 秒，15–180 秒 | 第一端回报后等待另一端的时间。两端就绪即合并。到时或前一端距截止不足一分钟时，调度器可先发送已有结果，另一端继续按原期限执行。 |
| `longPollSeconds` | 25 秒，10–30 秒 | 空闲时单次长轮询的等待上限。有新任务时服务器会提前唤醒。 |
| `offlineSeconds` | 75 秒，60–300 秒 | 分别判断最近联系和接单轮询是否仍然有效。任务心跳不会刷新执行器就绪状态。 |

## 进程配置

[env.mjs](plugin/src/env.mjs) 在启动时读取 [runtime.config.json](plugin/src/runtime.config.json) 和允许的环境变量。DSH_HOME 沿用现有桌面路径规则，独立更新器仍限定在默认 Desktop 目录。调整进程参数在下次安全重启时生效。

| 环境变量 | 默认 | 范围 |
|---|---:|---:|
| ROOM_SQLITE_BUSY_MS | 1000 | 0–5000 |
| ROOM_SQLITE_CACHE_KIB | 512 | 128–65536 |
| ROOM_SQLITE_CHECKPOINT_PAGES | 128 | 1–16384 |
| ROOM_MYSQL_CONNECT_MS | 10000 | 1000–60000 |
| ROOM_SWEEP_MS | 30000 | 5000–60000 |

队列保持 WAL 与 FULL 同步。抢占进程锁时不等待。MySQL 继续禁用多语句。维护任务仍使用 ROOM_DB、ROOM_WITNESS、ROOM_MEDIA、ROOM_MYSQL_CONFIG、ROOM_COS_CONFIG 等独立环境变量，凭据由原私有文件提供。配置本身不会启动维护任务。

## 版本

发布版本只改 runtime.config.json 的 version，然后运行 `node scripts/sync-version.mjs --write`，生成 npm 元数据、锁文件、安装标签及旧 Mac 更新器所需的版本声明。运行 `npm run check` 校验一致性。[protocol.config.json](plugin/src/protocol.config.json) 记录协议号和各能力启用门槛，需随受测代码一起发布。浏览器只打包协议配置和展示函数。
