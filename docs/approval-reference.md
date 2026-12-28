# 审批接口与审计

[日常操作](../APPROVALS.md) · [架构](architecture.md) · [部署](../DEPLOY.md)

## 调用与权限

DSH 原会话保存工具调用和冻结参数。Mac 接收器通过签名通道转发申请。服务器执行器把第二个参数 `approval` 传给 `dsh(harness, workspace, signal, undefined, {approval})(job)`。文字消息、执行进度和历史记录不能产生批准。

所有者控制台用 `room.approvalState()` 读取待办。登录后恢复 `?page=approvals`。核对身份、会话、来源、CSRF 及二次确认后调用 `room.owner`。决定携带独立请求编号 `id`、`op: "decide"`、原始 `step`、`check: true` 和 `value: {job, key, choice}`。

| choice | key | decision |
|---|---|---|
| `allowed-once` / `rejected` | 待处理申请 | `once` / `reject` |
| `allow-reviewed` | 已在原设备核对的申请 | `reviewed` |
| `allow-step` / `allow-task` | 具备 `stepGoal` / `taskGoal` 与编辑范围的申请 | `step` / `task` |
| `revoke-task` | `taskGrants` 中的授权编号 | 立即撤销该授权 |

`configureAccess` 校验配对和设置修订号。任务创建与领取时必须属于同一次 Full Access。用 `access` 查看默认模式，`stepPolicies` 查看各步实际授权，`worker.approvalCapabilities` 查看当前接收器策略。没有能力报告时不开启常规读取豁免。

## 设备核验

- `ownerReview` 开启时，无法展示或超过 96 KiB 的参数只上报操作类别、字节数和原因。可展示的参数超过 3,000 字节时按 12 KiB 分段，核对完整后才可审批。本地 HarnessClient 上限为 3,000 字节。
- `automationSince` 是启用本机核验的毫秒时间戳。其后新建的合格 Full Access 任务可自动处理仅命中关键词或不超过 1 MiB 的长文档。凭据特征、敏感路径和隐藏字符仍需核对。无效或不匹配的调用直接拦截。
- 同一步内按调用编号或工具名与规范化参数识别重复申请。键序、命令说明和单独申请沙箱升级不改变操作身份。相同申请等待先前决定。服务器在拒绝送达后等设备确认，再向其余申请发送自动批准。拒绝或结果不确定后，重复申请只传 `reason: "repeat"` 和必要的协议字段。原文、摘要指纹均不上报。不同脚本能否实现相同效果不在此判断范围内。
- 每步最多并行 8 项审批。重叠等待只计一次。`approvalStandby` 可在有在线人工待批时临时增加同端普通任务名额，仍受并发和资源限制。具体时长见[配置](../CONFIG.md)。

## 回执

`approvalHistory` 和任务的 `approvalTiming` 使用同一份回执。控制台决定在提交前记录，自动决定在设备领取时记录。授权仅存在于运行实例，换步、取消、结束或重启后不再使用。恢复时不重放。

| 字段 | 如何解释 |
|---|---|
| `decision` | 除上表外，`full` 为 Full Access，`auto` 为临时授权，`blocked-repeat` 为重复拦截 |
| `grantActivated` | 首项是否激活过授权。当前授权以 `taskGrants` 为准 |
| `outcome` | 设备报告的结果。`unconfirmed` 需要核实，不能当作未执行 |
| `receiptDeadline` / `receiptExpired` | 第一次送达后最多等 60 秒，不超过原截止时间。轮询不延时 |
| `lateAt` / `conflictAt` | 迟到回执不恢复授权。出现冲突时查 `firstOutcome` 和 `secondOutcome` |
| `closure` / `reminder` | 任务关闭原因和通知状态，均不能替代设备回执 |

回执传输失败可在 3.5 秒内用相同编号和结果发送至多三次。只重传回执。开启审核摘要后，SQLite 保存经筛选的任务摘要、动作、目标、字节数和决定时间，不保存可执行回调、完整脚本或文件内容。记录随任务清理。
