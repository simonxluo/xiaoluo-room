# Room 配置

## 房间设置

在所有者控制台的「房间设置」中保存后生效。任务数、并发数、每分钟提交量、审批窗口、领取等待、长轮询、离线判断、历史条数、会议和媒体等 37 项的默认值和范围见 [room.config.json](plugin/src/room.config.json)。运行中的任务保留已确定的截止时间，已开始的审批保留原窗口。

每个持久化队列各有一份私有文件。队列为 `tasks.sqlite` 时，同目录文件名为 `tasks.sqlite.room.json`，权限 0600。文件包含格式号、所有者指纹、修订号和配置值。内存队列不写文件。首次启动读取已有 SQLite 设置，之后在校验修订号的同一写事务中更新兼容记录，并在同一目录写入临时文件、同步、原子更名。仅在启动和保存时读取磁盘。

备份与恢复时把两份文件作为一组，SQLite 使用在线备份。崩溃后若仅文件或数据库写入了较新的设置，重启时校验后采用较高修订号并补齐另一份。两种存储无法保证跨文件原子提交。若二者同号异值、格式损坏、所有者不匹配或权限不安全，拒绝加载。停止写入，核对同一所有者的可信备份后一起恢复。日常使用控制台保存以避免修订冲突。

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
