# Room 的运行路径和代码边界

一次创作请求可能需要两台设备，但只应有一个调度者。服务器负责确定谁提出了请求、哪台设备可领取、是否已回报和该把成品交给谁。Mac 通过出站请求领单，使用自己的工作区与已授权工具。

## 从一条消息追到结果

```mermaid
sequenceDiagram
    participant IM as 私聊桥接
    participant C as control
    participant H as 服务器服务
    participant DB as SQLite
    participant M as Mac 接收器
    IM->>C: 已验证的原始事件与可信绑定
    C->>H: 查询消息处理记录
    alt 普通聊天
        H->>DB: 记录 im
        C-->>IM: 交原会话
    else 查询与状态
        H->>DB: 查询当前绑定的记录
        C-->>IM: 回复已有事实
    else Mac 任务
        C->>H: 提交目标与设备
        H->>DB: 同一事务保存来源、任务和预算
        C-->>IM: 首次受理时返回编号
        M->>H: 签名轮询和领取
        H->>DB: 校验并记录领取
        M->>M: 执行并保留本地回执
        M->>H: 回报步骤结果
        H->>DB: 核对步骤与回报
        H->>IM: 再查绑定后投递
        H->>DB: 保存投递结果
    end
```

普通聊天分支记录处理归属。在开启自然语言派工的已绑定私聊中，[上下文解析](../plugin/src/conversation/context.mjs)可从紧邻的上一条消息提取一个公开网页对象。[请求仓储](../plugin/src/persistence/request-repository.mjs)在派工事务中复核绑定、时效和来源编号。设备和执行意图必须来自当前消息。`room_facts` 提供会话内的只读快照，`xiaoluo_room` 提供会议读写。目前没有让普通对话 Agent 追加派工的工具。直接修改队列表会破坏去重和授权边界。跨端接力只传文字摘要。

## 前项验收与工具审批

有依赖的普通任务通过 `newAfter` 提交，`after` 指向前项编号。控制台依据 `jobs[].dependency.canAccept` 显示验收入口。所有者核对产物后提交 `accept`，带新请求编号、`check: true`、报告步骤和 `value: {job, digest}`。领取事务重新校验前项，验收只放行直接后项。诊断和快问不参与依赖。

工具操作单独走[审批接口](approval-reference.md)。接受前项结果不会授予工具权限，拒绝某次操作也不会取消独立任务。

## 会议与派工共用连接

Mac 面板经 [进程内通道](../plugin/src/conversation/meeting-transport.mjs) 调用已配对接收器。服务器面板在本进程直接调用 [会议服务](../plugin/src/server/chat.mjs)。两条调用在同一个 [消息仓储](../plugin/src/persistence/chat-repository.mjs) 汇合。作者由入口确定。会议请求只能收发消息，不能领取任务或批准操作。等待新消息期间不占用任务执行槽和数据库事务。

`chatPoll` 以代次和游标读取窗口，`chatSend` 以作者和发送编号去重。消息接收编号、助手读取记录、实际任务回报各自有独立的含义。迁移步骤见[会议记录迁移](migration.md)。

## 代码从哪里读

`plugin/src` 是运行时源码。仓库根部的 `src` 是指向它的符号链接。包对外开放的入口以 [package.json](../plugin/package.json) 的 `exports` 为准。站点应依赖这些入口，部署时复制完整源码树。

| 位置 | 负责 | 边界 |
| --- | --- | --- |
| [control](../plugin/src/control.mjs) 和 [conversation](../plugin/src/conversation/) | 处理绑定事件、意图分类、事实查询和回复 | 不打开任务库，不读取模型指定的身份 |
| [host](../plugin/src/host.mjs) 和 [server](../plugin/src/server/) | 组装服务。Owner 管所有者操作，Device 管签名请求，Scheduler 调度本机，Delivery 处理投递 | 模型调用和网络等待留在事务外 |
| [domain](../plugin/src/domain/) | 结果判定、任务依赖、会话绑定、权限与审批内容规则 | 无 SQL，无设备控制 |
| [persistence](../plugin/src/persistence/) | SQLite 连接、迁移、任务状态转换、仓储与变更记录 | 队列持有事务，仓储按职责操作数据。Mac 只使用本地执行记录和数据库连接 |
| [mac](../plugin/src/mac.mjs) 和 [worker](../plugin/src/worker/) | 领取、进度、待发回报和本地媒体 | 不了解服务器队列表，不加载服务器审批中心 |
| [agent](../plugin/src/agent.mjs) 和 [execution](../plugin/src/execution/) | 两端共用的 DSH 会话、审批回调和压缩续接 | 只处理当前步骤，不代替调度器 |
| [maintenance](../maintenance/) | 按需运行的 MySQL 同步、COS 归档和恢复工具 | 不进入消息、领取或审批的同步调用链 |

[插件入口](../plugin/index.js)注册会议工具，[客户端](../plugin/client.js)显示会议面板。[运行模式](../plugin/runtime.js)决定是否加载调度器或接收器。飞书私有控制台和用户登录不在公开插件内。

## 两类保护各自负责什么？

- 写入围栏保护调度表。宿主开启 `protectWrites` 后，只有 Room 事务内的写入才会通过检查。它用于防止误写，无法阻止数据库管理员。
- 独立校验库保存来源和进度。开启存储试点后，用于发现任务库回档。它不能代替备份，和任务库一起回档也会丢失依据。

MySQL 保存每个来源、记录类型和业务键的**最新投影**。同一任务多次变更会覆盖同一行。实时查询仍使用 SQLite。附件归档需要单独的文件通道和定时器。见[试点启用顺序](../ROOM-PILOT.md)。

## 修改后怎样验证

`npm run check` 覆盖仓储事务、[跨层依赖](../test/architecture.test.mjs)、签名和防重、[会话绑定](../test/collaboration.test.mjs)、插件包内容、安装器及会议重连。MySQL 事务测试需要本地临时实例。上线前在独立目录验证旧队列迁移、备份恢复和真实设备交付，避免重放历史单。
