# Mac 协作设置与待审批状态

## 使用范围

2.2 起，已配对的 Mac 接收器可以从 DSH 取得模型标识和支持的推理强度。它只为之后创建的 Mac 协作会话保存偏好。服务器当前会话、Mac Desktop 全局默认、已有任务和等待审批中的操作保持原样。选择跟随默认设置可移除偏好。

旧接收器、独立 headless、无法取得模型目录的客户端和过期快照都不能保证支持编辑。模型服务、密钥、工具权限、目录和审批策略继续由本机管理。这条通道不能执行任意命令，也不能批准工具请求。

## 私有控制台接入

沿用控制台认证和所有者绑定，在服务端调用 `room.state().macSettings`。没有快照时隐藏编辑器。只在已配对、设备近期有联系、`fresh` 为真、`supported` 包含 `selection` 且没有 `pending` 或 `deferred` 的变更时允许提交。

- `models` 给出可选择的 `provider`、`model` 和 `efforts`。界面只能选择上报的值。`values.selection` 是本机当前保存的偏好，`null` 表示跟随默认。
- 由所有者明确确认后调用 `room.owner({op:'configureMac',id:crypto.randomUUID(),check:true,step:settings.deviceRevision,value:{selection}})`。`selection` 可以是 `null`，也可以是含 `provider`、`model` 和可选 `reasoningEffort` 的对象。校验当前配置版本后提交，服务端等待设备签名确认。请求有效期默认 10 分钟，可在房间设置调整。
- `change.state` 的 `pending` 或 `deferred` 表示等待。`applied` 表示同一配对设备已确认本地保存。`expired`、`rejected`、`conflict` 需重新读取。避免自动重复提交。
- 新建会话时先选模型并读取实际值。只有 `currentRevision===deviceRevision` 且 `current` 与所选模型及指定强度一致时，界面才可显示会话验证通过。读回失败时若有用户指定的偏好，停止本次执行，避免把请求静默送到另一个模型。

## 运行与升级

设置协商使用现有的 HTTPS 设备签名，不需要新增端口。设置与任务使用不同的操作类型。设置读写不会启动模型、接管原任务或向飞书发送进度。私有存储按站点与设备配对隔离。服务端保留当前配对的最新快照，设备本地保留偏好和最近一次保存回执。控制台不要记录密钥、提供者对象、工具输入、目录或审批正文。

支持会话事件的 Host 可以报告当前协作会话的待审批状态，只发布固定进度文字。只有原本有权审批的客户端可以作出决定。旧版在模型调用中无法升级自身。确认旧任务和审批已结束后，保留原配对、状态和启动方式，在可信本地目录分版本安装，先验证回退再切换。不得同时启动两个接收器。

测试可运行 `node --test test/device-settings.test.mjs test/mac-settings.test.mjs test/pools.test.mjs`。
