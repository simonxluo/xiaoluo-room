# 小罗 Room 存储与通信试点

插件安装、代码更新和存储启用是三个独立步骤。先用隔离副本演练。只需要 MySQL 时，保留原来的文件通道，只传 `storage: {witness: process.env.ROOM_WITNESS}`。无需配置 COS，也无需切换 Mac 文件目录。

## 上线前先核对

- **检查本地状态**　指定已有的 `ROOM_DB` 后运行 `node maintenance/room-maint.mjs status`。命令以只读方式打开数据库，不迁移表、不创建校验库、不连接云端。`enrolled: false` 表示本地任务库没有登记。若指定的校验库已存在或残留变更表，检查会报不一致，应先对账。已登记时还需要原 `ROOM_WITNESS`。`changes` 是本地积压，`high` 和 `ack` 分别为变更序号上界和本地已确认序号。只有定时任务的运行记录及远端 `room_cursor.synced` 能证实持续同步。
- **明确历史范围**　`room_history` 按来源、类型、业务键保留最新值。相同任务的多次变化会覆盖同一行。第一次只导入仍在本地的合规记录。默认七天清理已移除的记录要从历史备份另行核对。切勿用旧库覆盖当前调度库。独立校验库与 MySQL 都不能恢复完整队列。
- **核定私人数据**　目标、备注、结果、回执、会议正文与审批摘要可能含私人信息。审批标识会做摘要处理，正文仍可能可读。远端没有自动清理期限。使用独立库和最小权限账号，校验服务端证书，安排数据留存和恢复测试。首次同步先不设 `ROOM_SNAPSHOTS`。
- **同一维护窗口切换**　先准备好依赖和宿主配置，停旧写入者、备份、登记并以匹配的校验库启动。登记后再用缺少 `storage.witness` 的旧宿主启动会被阻止。不能只执行 `enroll` 然后等待下一次常规发布。
- **验收**　确认新任务和审批在本地正常，手动同步并按业务键核对样本。每轮最多 64 批，每批最多 200 行，首轮可能需要多次运行。定时开启后检查连续两个周期的远端时间、游标和本地积压。再演练断网补传与恢复。

## 先读结论

- 服务器的 JuiceFS 继续提供已授权输入和旧文件。新增媒体走单独的签名文件入口，接收成功后即可交付。按同一小时最多一次应用层归档 PUT 设计，空闲不写，失败和大文件顺延。原有 JuiceFS、网站和旧备份的请求独立计费。
- Mac 以本地工作目录承接输出，按设备绑定和内容摘要缓存输入。默认上限 2 GiB，单件超过 128 MiB 不进缓存。只有可重取输入参加淘汰。编辑产生独立副本，不自动覆盖服务器的可编辑源文件。
- SQLite 裁决领取、审批与执行。MySQL 通过独立历史库接收业务记录，业务键和 JSON 负载保存在 room_history 表中，room_cursor 保存各代次进度。历史记录按来源隔离。同步是单向的。实时调度和现有界面仍读 SQLite。第三方群历史和面板需明确指定可迁字段。
- 任务和会议共用 Node Host，维护任务各自启动后退出。两端会议插件和接收器按[迁移说明](docs/migration.md)同批切换到内嵌聊天室，停用原消息入口。旧文件任务结束前保留原挂载。
- 聊天室默认随 Room 启用。后台同步、文件服务、归档和限速需要单独配置。Mac 正式接收循环会为已经执行的步骤保存独立去重记录。发生回档或外部操作结果不明时，禁止自动重做。

## 在隔离目录复现

使用 Node 24.13 以上和 npm。完整检查覆盖维护、核心和插件测试，校验版本、运行脚本和插件包内容。维护依赖只在独立目录安装。

```sh
npm run check
node --unhandled-rejections=strict --test test/storage.test.mjs test/chat.test.mjs
node maintenance/bench.mjs
node --max-old-space-size=128 maintenance/large-test.mjs
```

只有提供 ROOM_TEST_MYSQL_PORT 时才执行真实 MySQL 事务测试。此开关专供本机隔离的临时 MySQL 8.0 实例，库名 room，测试用户为测试容器的 root，禁止指向现网。大文件测试用本地稀疏文件，实际读取 20 GiB 流，不上传。基准脚本默认对比开关关闭和开启。环境变量 ROOM_BASE 可指定原版 plugin/src 的绝对路径。

## 启用顺序

1. 先在隔离副本工作。停止试点端旧写入者并用 SQLite 一致性备份建立回退点。禁止直接热复制单个 WAL 数据库文件。按 DEPLOY.md 先绑定负责人。确定服务器本地文件目录和独立回档校验库，二者都不能放在 JuiceFS 中。校验库不得和任务库一起回档。
2. 初始化前确认试点目录归运行用户所有且权限为 0700，配置文件为 0600。服务器和维护任务必须使用同一运行身份。下方为示例路径，不创建也不修改生产资源。

```sh
export ROOM_DB=/var/lib/xiaoluo-room/queue/tasks.sqlite
export ROOM_WITNESS=/var/lib/xiaoluo-room/witness/dispatch.sqlite
export ROOM_MEDIA=/var/lib/xiaoluo-room/media
export ROOM_MYSQL_CONFIG=/etc/xiaoluo-room/mysql.json
export ROOM_COS_CONFIG=/etc/xiaoluo-room/cos.json
npm ci --prefix maintenance --ignore-scripts
node maintenance/room-maint.mjs enroll
node maintenance/room-maint.mjs status
```

3. 在可信服务器桥接层的 host 选项中传入下方 storage。先关闭 receive，验证 HTTP 路由和读取能力后，在一台试点 Mac 上开放。务必保留旧 root。外部桥接层由部署环境提供，本仓库未包含正式站点的路由配置。

```js
storage: {
  witness: process.env.ROOM_WITNESS,
  media: process.env.ROOM_MEDIA,
  receive: false,
  splitDelivery: true,
  progressMs: 100
}
```

- 将 bridge.attach 收到的 handleFile 绑定到与 device 同级的 POST file，在 JSON 中间件之前传入原始 Node 请求与响应。保持 HTTPS，透传 X-Room-Envelope，二进制请求体上限 1 MiB，不接受任意文件路径。`device` 接口保留签名包 24,000 字节上限。可向 `room.device(raw, signal)` 传入 HTTP 断连信号，及时取消聊天长轮询。
- 如需发放共享输入，由可信业务端提供同步的 storage.inputs(job) 函数。按当前用户和任务返回已授权的 path、sha、size、ext、version 列表，最多 32 项。版本是字符串，路径只在服务器使用。必须从本地索引取清单，避免在请求线程同步扫描挂载盘。无清单时不会浏览任意共享文件。未获准的输入不得通过提示词指定。诊断任务不进入归档。
- Mac 和服务器均需安装包含本次变更的版本。先验证诊断、重新配对和原始挂载回退。新版的二进制传输由 poll 和 claim 双方协商。任务步骤一旦领取就保持存储方式不变。界面桥可用 room.state().jobs 中的 storageState 区分 received 与 archived。
- 把 access、profile、token、审批原文、锁和本机私钥留在原系统。历史正文和附件索引涉及私人数据，正式同步前核定保留期、访问范围、容量和数据库备份。现有应用继续使用原库和原账号。

4. MySQL 配置是 mysql2 连接对象，使用内网主机、独立 database、user、password 与已核验的 TLS 选项。账号仅能维护独立库。可选 ROOM_SNAPSHOTS 指向私有 JSON 数组，元素包含 name（group 或 panel）、path、table、key 和 columns。字段要根据实际 schema 白名单配置，使用稳定唯一键，禁止导出敏感字段。滚动快照无法保留周期内新增又删除的记录。可选快照读取失败时，主同步会继续提交已入队的变更，随后以失败状态退出。修正快照后再次同步，并分别核对数据。批次确认后才清变更表。禁止从历史表启动调度。
5. COS 配置使用 Bucket、Region、SecretId、SecretKey，可带临时 SecurityToken。仅授权试点私有前缀 room-archive/v1/ 的必要操作，确认同地域内网解析和保留策略。独立测试桶先验证 PUT、HEAD、Range GET 与恢复。单卷最大 4 GiB 含索引和 TAR 对齐。20 GiB 至少占 6 个小时槽。每个上海自然小时最多发起一次归档 PUT，无自动拆块或重发。异常确认仍可能产生读请求。
6. 分别手动执行 sync 和 archive 后核对 status。maintenance/systemd 下为两个服务和两个定时器的模板。先调整运行用户、工作目录、Node 路径、配置和锁文件目录，再对试点启用。同步按上海时间每小时 00、15、30、45 分运行，归档整点运行。两个任务使用独立的锁，长时间上传不会占用同步名额。不得让多个服务器同时写同一前缀。

```sh
node maintenance/room-maint.mjs sync
node maintenance/room-maint.mjs archive
node maintenance/room-maint.mjs status
node maintenance/room-maint.mjs restore '任务ID/原始步骤/original/文件SHA256' /独立恢复目录/新文件
```

7. 保留原件直至验证恢复。ROOM_RECOVERY_BATCHES 可以指定一个私有 JSON 文件，内容为所需批次 UUID 数组，支持重新读取对象内清单。恢复目的文件必须不存在。ROOM_VERIFY_PRUNE 默认关闭。只有恢复演练通过后才可设为 1。此时每轮最多核对 8 个任务记录已回收的资产，云端完整重读验算成功后才回收 SSD 副本。会额外产生读请求。Mac 上传暂存副本按配对身份确认云归档后回收。任务输出工作目录及异常中断文件需单独监控，禁止用缓存清理规则删除未交付数据。
8. 聊天记录由 Room 的 SQLite 数据库保存，可独立于存储试点使用。服务器在同一 Host 内调用 `room.chat`，Mac 复用已配对的 HTTPS 设备签名通道。长轮询最长 12 秒，首次连接和重连只取最近 100 条，不补发历史提醒。保持连接时，每页按编号顺序读取最多 100 条，连续处理突发消息。已启用 MySQL 的房间沿用 `room_chat` 变更源，无需额外的消息同步服务。

### 离线导入旧会议记录

先停止旧消息写入和 Room 服务，保留数据库及原始日志的备份。在副本上先演练，再对实际数据库运行。存储试点已启用时要保留原 `ROOM_WITNESS` 环境配置。

```sh
node maintenance/import-chat.mjs "$ROOM_DB" /path/to/room.log
```

日志每行一个 JSON 对象，包含严格递增的正整数 `id`、毫秒时间 `t`、原作者 `who` 和正文 `text`。先按[迁移步骤](docs/migration.md)转换队列。离线工具把 `server-lead` 统一为 `server`，补齐去重标识，保留原编号、缺号、时间和正文。导入后核对返回的 `count`、`first`、`last` 和新增行数 `inserted`。空库首次导入会更换会议代次，历史消息不会触发唤醒。已有记录时仅接受行数和内容完全相同的复核。重复编号、乱序、冲突或无效行会回滚整次导入。确认无误后只启动内嵌聊天室，核对双方最新编号和一次双向收发。

## 证据与停止条件

- 任何重复执行、越权、消息缺失、每小时第二次业务 PUT、恢复摘要不符都立即停相关入口。持续两个周期无同步成功时检查 room_cursor、磁盘和网络。最老归档等待、待写字节、预留磁盘和丢失回执要单独观察。
- 灾备回档先停双端与两种维护任务，冻结旧写入者。保全数据库、外部校验库、Mac 记录与外部回执。先用隔离副本核对。仅在明确回档时执行 quarantine 加原来源 UUID，旧任务和未确认变更保存在 room_quarantine、room_recovery_changes，换代后仍暂停。核对已执行动作、未决归档、缺失消息及新旧游标后，执行 resume-reviewed 加新来源 UUID。两库同时回档无法单靠本地校验识别，需依据独立备份与回执对账。
- 文件服务回退先关闭 receive，保留新版 reader、原件、上传重试和旧挂载。等待在途任务和下载窗口结束。停用定时器不会清空变更表。不要把原版程序直接指向已登记的新库。若会议出现异常，先停止写入并核对已保存记录，避免两个服务同时接收消息。
- 生产放量前仍需真实 Mac 睡眠重连、受限的测试桶上传、跨卷恢复、服务端并发压力，以及至少七天覆盖高峰的试运行。先核对既有数据库负载和每日 COS 账单，原有备份保留到恢复验收通过。
