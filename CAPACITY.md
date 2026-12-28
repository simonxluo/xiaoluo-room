# 并发与服务器资源

## 调整普通任务并发

在[房间设置](CONFIG.md)调整 `serverWorkers`（默认 1，范围 1–2）或 `macWorkers`（默认 2，范围 1–4）。Mac 仅 Host 支持并行。快问和诊断单独调度。下调不终止已领取任务。

宿主的 `approvalStandby` 默认关闭。开启后，同端有在线人工待批时可临时增加一个名额，仍受并发与资源限制。

用 [`macCapacity(room.state())`](plugin/src/console-view.mjs) 对照保存值 `saved`、上限 `limit`、运行数 `running` 和连接状态 `connection`。`review` 为真时先核对执行结果。仅凭 `room.preferences()` 无法判断设备空闲。

## Linux 服务器何时暂停和恢复

查看 `room.state().capacity.pauseBackground`。任一指标触及暂停线即暂停新后台计算。严重压力只将 `capacity.level` 标为 `critical`，不额外终止任务。排队任务保留编号和截止时间，已运行任务、诊断、Mac 接单、投递和回执继续。

| 指标 | 暂停线（默认） | 严重压力 | 恢复条件 |
|---|---:|---:|---:|
| 可用内存 `reserveMiB` | ≤ 384 MiB | ≤ 256 MiB | ≥ 预留值 + 64 MiB |
| 内存 PSI `memoryPressure` | ≥ 1% | ≥ 5% | < 0.5% |
| CPU PSI `cpuPressure` | ≥ 20% | ≥ 50% | < 10% |
| 每核一分钟负载 | ≥ 1 | ≥ 1.5 | < 0.75 |

[采样器](plugin/src/server/capacity.mjs)按需读取，缓存 5 秒。可用内存取 Linux `MemAvailable` 和 Node 进程可用内存的较小值。PSI 取 `some avg10`，表示近 10 秒有任务因资源不足停顿的时间占比。

恢复需内存有效且所有可读指标持续达标，经过 `recoverySeconds`（默认 30 秒）后再次采样确认。波动或内存缺失会重计时。缺失值为 `null`，`unknown` 保持原状态。其他读数仍可触发暂停。

## 验证与回退

先记录主对话和投递延迟、最低可用内存，再加一项轻任务复测。若延迟或内存压力明显上升，恢复原并发和阈值。采样无法限制已启动进程的内存增长。

运行 `node --test test/capacity.test.mjs test/pools.test.mjs` 验证暂停和恢复。
