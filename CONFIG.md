# Room 配置

## 房间设置

控制台保存后用 `room.preferences()` 核对 `revision` 和 `values`。`configureRoom` 用当前修订号作 `step`，`value` 只传改动项。冲突先刷新，回退用最新修订号提交原值。

[默认值与范围](plugin/src/room.config.json) · [并发与资源](CAPACITY.md) · [Mac 模型](DEVICE-SETTINGS.md)

| 参数 | 默认值 | 作用 |
|---|---|---|
| `macMinutes` / `serverMinutes` | 180 / 10 分钟 | 普通任务期限，10–720 分钟 |
| `approvalMinutes` / `waitWindows` | 60 分钟 / 3 窗 | 领取时确定，乘积为本步审批等待预算 |
| `selectionMinutes` | 10 分钟 | Mac 模型偏好等待设备确认的期限，5–120 分钟 |
| `maxJobs` / `jobsPerMinute` | 12 / 6 | 排队、运行、待投递和投递中的非诊断任务总数 / 每分钟提交上限 |
| `handoffs` | 1 | 0 关闭接力。私聊需指定顺序，Mac Host 近期轮询且就绪，只交接一次 |

成组备份 SQLite（在线备份）与同目录 `<库名>.room.json`（0600）。启动、保存时同步较高修订号。同号异值、文件损坏、属主或权限异常时，停写并成组恢复同一所有者的可信备份。

## 会话绑定与等待时间

[宿主](DEPLOY.md)的 `origin()` 从可信适配器取 `chat`、`session`、`workspace`，旧任务需切回原绑定。开启 `natural` 后，`naturalMac` 控制派工，`naturalMedia` 配合 `mediaGoal` 识别媒体。

| 参数 | 默认秒数（范围） | 等待条件 |
|---|---|---|
| `compareWaitSeconds` | 60（15–180） | 双端结果合并，距截止一分钟内可先发 |
| `longPollSeconds` | 25（10–30） | 空闲长轮询上限 |
| `offlineSeconds` | 75（60–300） | 联系与轮询分别计时，心跳不刷新轮询 |

## 进程配置

[运行配置](plugin/src/runtime.config.json) 的 `facts` 中，`macWakeNames` 应覆盖会议插件的 Mac 别名。`inboundMaxAgeMs` 限制原始消息时效（5 分钟），`contextTtlMs` 限制相邻消息链接续接（10 分钟）。另见[查询词表](plugin/src/facts.config.json)和[协议门槛](plugin/src/protocol.config.json)。

[整数参数](plugin/src/env.mjs)重启生效。移除覆盖值后重启可恢复默认。

| 环境变量 | 默认 | 范围 |
|---|---:|---:|
| `ROOM_SQLITE_BUSY_MS` | 1000 | 0–5000 |
| `ROOM_SQLITE_CACHE_KIB` | 512 | 128–65536 |
| `ROOM_SQLITE_CHECKPOINT_PAGES` | 128 | 1–16384 |
| `ROOM_MYSQL_CONNECT_MS` | 10000 | 1000–60000 |
| `ROOM_SWEEP_MS` | 30000 | 5000–60000 |

`DSH_HOME` 指定桌面配置根目录。维护变量见[存储配置](ROOM-PILOT.md)。运行 `node --test test/room-config.test.mjs test/env.test.mjs` 验证。
