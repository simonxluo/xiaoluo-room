# Room 存储试点

SQLite 负责调度和审批。MySQL 历史同步与 COS 媒体归档默认关闭，可独立启用。COS 依赖签名文件通道。队列和会议见[迁移指南](docs/migration.md)。

## 隔离测试

在单独的测试副本根目录用 Node.js 24.13+ 运行。默认模拟 COS，跳过真实 MySQL。仅为本机临时 MySQL 8.0 设置 `ROOM_TEST_MYSQL_PORT`。测试以 `root` 写入本机 `room` 库，严禁指向生产库。

```sh
npm ci --prefix maintenance --ignore-scripts
node --test maintenance/transport.test.mjs test/storage.test.mjs
```

可运行 `node maintenance/large-test.mjs` 验证本地 20 GiB 跨卷读取，不上传。

## 登记与启动

按[部署指南](DEPLOY.md)绑定所有者，先在副本演练。宿主和维护任务用同一账号，本地目录用 `0700`，配置文件用 `0600`。校验库须独立备份，禁止随队列回档。

```sh
export ROOM_DB=/var/lib/xiaoluo-room/queue/tasks.sqlite
export ROOM_WITNESS=/var/lib/xiaoluo-room/witness/dispatch.sqlite
node maintenance/room-maint.mjs status
```

`status` 只读本地状态。两库不一致或 `holding` 为真时停写对账。仅当 `enrolled` 为假且校验库不存在时，停写，做 SQLite 一致性备份，再执行 `node maintenance/room-maint.mjs enroll`。复查 `status` 并记录 `source`。**登记后每次启动都需要原校验库。** 给 `host` 加上 `storage: {witness: process.env.ROOM_WITNESS}` 后启动并验证审批。

## MySQL 历史同步

`ROOM_MYSQL_CONFIG` 指向 mysql2 连接配置文件（JSON）。使用独立库和最小权限账号，校验 TLS 证书。任务、会议和审批摘要可能含私人信息。远端不自动清理，先约定保留期限。

首次不设 `ROOM_SNAPSHOTS`，执行 `node maintenance/room-maint.mjs sync`。仅导入本地尚存记录。`room_history` 按来源、类型和业务键保留最新值，无法恢复调度队列。积压 `changes` 未清可重试。空闲时抽查记录，核对同一来源的 `room_cursor.seq`、`ack`、`high` 是否一致。

`ROOM_SNAPSHOTS` 可指向 JSON 数组文件，每项含 `name`（`group` 或 `panel`）、`path`、`table`、唯一键 `key` 和非敏感列 `columns`。快照失败时主同步可能已提交，分别核对后重试。

## 签名文件通道与 Mac 缓存

1. `ROOM_MEDIA` 用共享挂载外的本地目录。`storage` 增加 `media: process.env.ROOM_MEDIA, receive: false`，保留原 `root`。在 `device` 同级接入 HTTPS `POST file`，透传 `X-Room-Envelope`，请求体限 1 MiB。JSON 解析前把原始请求和响应交给 `bridge.attach` 的 `handleFile`。
2. 宿主 `storage.inputs(job)` 按用户和任务同步返回已授权输入，最多 32 项。每项含绝对路径 `path`、`sha`、`size`、`ext` 和字符串 `version`。路径仅留在服务器。
3. 启用 `receive: true`，验证 Mac Host 协商 `fileV1` 并交付文件。复用同一输入验证摘要与独立副本。Mac 按摘要缓存输入，每个配对默认 2 GiB，超过 128 MiB 的单件不缓存。

## COS 归档与恢复

`ROOM_COS_CONFIG` 指向含 `Bucket`、`Region`、`SecretId`、`SecretKey` 和可选 `SecurityToken` 的私有 JSON。用私有测试桶，仅对 `room-archive/v1/` 开放 PUT、HEAD、GET，限单个写入者。每个自然小时最多一次归档 PUT，每卷含索引最多 4 GiB。任务 `storageState` 从 `received` 变为 `archived` 后再恢复到新文件。恢复预览时，将下方路径的 `original` 换成 `preview` 并使用预览文件摘要。

```sh
node maintenance/room-maint.mjs archive
node maintenance/room-maint.mjs status
node maintenance/room-maint.mjs restore '任务ID/原步骤号/original/文件SHA256' /独立恢复目录/新文件
```

`ROOM_RECOVERY_BATCHES` 可指向批次 UUID 数组文件以读取云端清单。确认 `verified` 并比对原件。

恢复验收后才可为 `archive` 命令或其定时服务设置 `ROOM_VERIFY_PRUNE=1`。仅回收任务记录已清理的文件。每轮最多回读 8 项，校验成功后删除服务器副本，另计读请求。Mac 收到归档确认后才删除上传暂存。

## 定时运行、停用和回档

调整[服务模板](maintenance/systemd/)中的用户、路径、锁和环境文件。按需启用 `room-sync.timer`（每 15 分钟）和 `room-archive.timer`（每小时整点）。连续两轮核对日志、`room_cursor.synced`、未确认卷 `unsettled`、待归档字节 `bytes` 和可用磁盘。

- 重复执行、越权或校验失败时立即停相关入口和定时器，等待在途服务退出。停同步后 `room_changes` 仍增长。用 `receive: false` 停接收，保留下载、补传和原挂载。有领取记录仍需 `media`。
- 回档时停双端及维护任务，保全两库、Mac 记录和外部回执。用副本核实回档后才执行 `node maintenance/room-maint.mjs quarantine 原来源UUID`，取消未完成任务、隔离变更并冻结新来源。核对执行记录、未决归档和游标后执行 `node maintenance/room-maint.mjs resume-reviewed 新来源UUID` 再启动。结果不明的操作禁止重跑。
