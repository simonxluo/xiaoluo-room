# 接入与回退

## 宿主要求

单个长期运行的 Node.js 24.13+ DSH 进程负责调度和投递。每个数据库只启动一个 host。首次启动时保存应用和所有者标识的摘要。更换身份后不会读取、投递或自动继承旧任务。已经有任务或配对记录的未绑定数据库需先备份并人工确定所属身份，推荐新建空数据库。数据库目录用本地磁盘，权限 0700。共享盘单独建立仅供本设备对使用的媒体目录，不允许其他用户替换目录或文件。设备通过 HTTPS 出站，使用 Ed25519 签名和带时间窗的随机数。保持设备时钟同步。

配置示意如下。所有带 get 前缀的函数都来自宿主已有的可信绑定。不要从 HTTP 请求读应用密钥、工作区、接收者或会话 ID。

```js
import {host} from './src/host.mjs';
import {dsh} from './src/agent.mjs';
import {feishu} from './src/feishu.mjs';
import {command} from './src/control.mjs';

const send = feishu({
  appId: getBotAppId(),
  secret: getBotSecret,
  recipient: getOwnersPrivateChat
});
const room = host({
  db: '/var/lib/xiaoluo-room/queue/tasks.sqlite',
  root: '/mnt/agent/room-media',
  link: 'https://console.example.org/xiaoluo/',
  principal: () => JSON.stringify([getBotAppId(), getOwnerOpenId()]),
  origin: () => ({
    chat: getOwnersPrivateChat(), session: getCurrentSessionId(), workspace: getWorkspace()
  }),
  protectWrites: true,
  ready: isOriginalOwnerAndBotConnected,
  server: job => dsh(getHarness(), getWorkspace(), getRuntimeSignal())(job),
  send
});

function onVerifiedFeishuMessage(event) {
  const consumed = command(event, {
    owner: getOwnerOpenId(), chat: getOwnersPrivateChat,
    allowed: canOwnerRunCommands(), natural: true, room, report: send
  });
  if (!consumed) return passToOriginalChatHandler(event);
}
```

示例显式开启了自然语言派工和写入围栏。宿主省略 `natural` 时只启用显式指令路由。会话绑定及房间开关见[配置说明](CONFIG.md#会话绑定与等待时间)。对每个已验证的原始飞书事件调用一次，包括图片和非文本消息，让中间插入的消息能够取消上一条链接的续接。只有本应用的真实私聊用户事件可接入。避免把合成事件、群聊、模型输出或旧版消息送入这条路径。运行时更换后重新获取绑定，所有者变化时须停用旧实例并重新配对。

## HTTP 接口映射

下表是挂在已有控制台路径下的相对地址。所有响应禁止缓存。反向代理应允许至少 40 秒读取超时，无需开放额外公网端口。

| 请求 | 身份校验 | 宿主处理 |
|---|---|---|
| POST device | Ed25519 签名由模块验证，失败返回 403 | 限制 JSON 请求体 24000 字节，将原始 UTF-8 字符串交给 `await room.device(raw)`。禁止透传到管理接口 |
| GET preferences | 所有者登录并检查状态权限 | 返回 room.preferences() 与会话的 CSRF 令牌。该读取不调用模型或会话快照 |
| GET state | 当前所有者登录 | 将 `room.state()` 作为 collaboration 字段供页面显示。文本按纯文本渲染 |
| POST room | 当前所有者登录、同源、CSRF、请求编号、敏感操作二次确认 | `room.owner(data)`，仅允许下表的操作。做法参见下文 |
| GET 或 HEAD files/{id} | 验证当前所有者身份，每次下载重新检查 | 只接收 32 位小写十六进制 ID，调用 `await room.download(id,res,req.method)`。未登录时经 OAuth 验证后只跳回原文件。严禁公开静态目录 |

| 管理动作 op | 参数 |
|---|---|
| pair / unpair | 绑定时 value 为 Mac 公钥的 SPKI DER base64url 字符串。清空在途任务后才能换设备 |
| new | id 为单次操作的 UUID，重试保持不变。target 为 mac 或 server，value 为目标，minutes 为 10 到 720 的整数。Mac Host 2.6 可选 quick 为 true，启用限时 10 分钟的纯文字快问 |
| configureRoom | 一次性 id、check 为 true、step 为读取的 revision、value 为有改动的字段。冲突时需重新核对 |
| probe | id 与 target 同上，一般选 mac |
| extend / cancel | value 为任务编号，step 为页面最后读到的步骤编号 |

接入时固定使用所有者私聊。投递前持久化 sending，上传后使用同一任务编号作为发送 UUID。只在收到 message_id 后写入完成状态。重启后把正在发送的记录列为待核对。飞书 IM 必须具备机器人消息发送和文件资源上传权限。参阅[上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create)、[上传图片](https://open.feishu.cn/document/server-docs/im-v1/image/create)和[消息内容格式](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json)。

## 发布和回退

1. 备份原服务、控制台适配、数据库及服务配置。正在运行的 SQLite 使用在线备份接口。备份与部署包分开存储，校验文件哈希。
2. 先在临时目录执行测试。宿主空闲时加载模块。确认飞书长连接和所有者私聊正常，游客不能读取任务或下载文件，未签名设备不能领单。
3. 配对后先检查连接，再执行真实任务。执行中的任务超时或结果未知时先对账。普通安装不要自动导入历史或发送消息。旧服务迁移请单独执行[离线导入和核对](docs/migration.md)。
4. 需要回退时先停止发起新任务，等待操作结束，核对 sending 与 running 记录。恢复原控制台和接入代码，重新加载原 DSH。保留新数据库和未核对的回执。涉及会议切换时按[迁移步骤](docs/migration.md)核对新旧消息差异。
