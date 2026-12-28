# 服务器接入

在 Node.js 24.13+ 的常驻 DSH 进程中，每个本地 SQLite 库只运行一个 `host`。数据库目录权限设为 `0700`。另建只有配对双方可写的共享媒体目录。两端校时，Mac 通过 HTTPS 主动连接。

## 接入飞书私聊

示例以仓库根目录为起点。宿主提供已验证的机器人、所有者、会话和工作区绑定。禁止从 HTTP 参数读取这些值或密钥。首次启动绑定应用与所有者，身份变更时停用原实例，核实数据归属后重新配对。

```js
import {host} from './plugin/src/host.mjs';
import {dsh} from './plugin/src/agent.mjs';
import {feishu} from './plugin/src/feishu.mjs';
import {command} from './plugin/src/control.mjs';

const send = feishu({
  appId: getBotAppId(), secret: getBotSecret, recipient: getOwnersPrivateChat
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
  server: (job, approval) =>
    dsh(getHarness(), getWorkspace(), getRuntimeSignal(), undefined, {approval})(job),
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

每个通过验证的本人私聊原始事件只交给 `command` 一次，包括会中断链接续接的图片。排除群聊、历史回放和模型输出。省略 `natural` 可只接收显式命令。飞书需开通[发送消息](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json)、[上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create)和[上传图片](https://open.feishu.cn/document/server-docs/im-v1/image/create)权限。

## 控制台路由

相对路径挂到已有控制台。响应禁用缓存，代理读取超时至少 40 秒。除设备接口外，每次访问均验证所有者登录和对应权限。

| 请求 | 处理方式 |
|---|---|
| `POST device` | 最多 24,000 字节。将 UTF-8 原文传给 `await room.device(raw)` 验签，失败返回 403。与管理接口隔离 |
| `GET preferences` | 返回 `room.preferences()` 和当前会话 CSRF 令牌 |
| `GET state` | 将 `room.state()` 放入 `collaboration`，按纯文本展示 |
| `POST room` | 校验同源、CSRF、请求编号、动作白名单和敏感操作二次确认，再调用 `room.owner(data)` |
| `GET/HEAD files/{id}` | 仅接受 32 位小写十六进制编号，调用 `await room.download(id,res,req.method)`。登录后只跳回原文件，禁止公开目录 |

按[所有者接口](plugin/src/server/owner.mjs)选择需要开放的动作。配对用 Mac 公钥，换设备前清空在途任务。`new`、`newAfter`、`probe` 每次生成唯一 `id`，同一请求重试沿用原值。`extend` 和 `cancel` 携带任务编号与页面读到的 `step`。

[房间参数](CONFIG.md) · [设备模型](DEVICE-SETTINGS.md) · [审批接入](docs/approval-reference.md)

## 上线与回退

1. 备份宿主、控制台和配置。SQLite 在线备份与同目录的 `<库名>.room.json` 成组保存和恢复，校验后与部署包分开存放。
2. 空闲时加载，确认游客无法读任务或文件、无签名设备无法接单。按[首单指南](docs/first-task.md)分别验证连接、文字和文件。
3. 回退前暂停新请求并核对 `running`、`sending` 和未知回执。投递以飞书返回 `message_id` 为准。保护新增数据后按[升级说明](UPGRADE.md)恢复，涉及会议迁移先[核对差异](docs/migration.md)。
