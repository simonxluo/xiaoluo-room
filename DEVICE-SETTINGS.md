# Mac 协作模型设置

只影响当前配对设备新建的协作会话。已有会话、服务器和 Mac Desktop 默认值不变。并发见[容量设置](CAPACITY.md)，工具权限见[审批](APPROVALS.md)。

## 核对正在使用的模型

控制台打开「设置 → Mac」，选择提供方、模型和推理强度，保存后发一条只读新任务。对照「协作会话已验证」和服务器的主模型。「跟随 Mac 默认设置」取 Mac 新会话的默认值，服务器改模型后需重新核对。

DSH 还可单独选择辅助模型。若希望都跟随当前会话，在两端宿主的模型偏好里，将会话标题、翻译、时间线报告及自动审查分别设为使用主模型。支持这些设置的 DSH 版本可在对应的 `auxiliary-model-<任务名>` 行配置 `model: primary`。推理强度按各任务的设置执行。

## 通过接口提交

1. 读取 `settings = room.state().macSettings`。无快照时隐藏编辑器。仅在已配对、在线、`fresh` 为真、`supported` 包含 `selection` 且无待处理变更时提交。快照满 90 秒失效。headless 不可编辑。
2. 按 `models` 选择 `provider` 和 `model`，可从该模型的 `efforts` 选择 `reasoningEffort`。保存原 `values.selection` 以便回退。
3. 按[所有者接口](DEPLOY.md)核对登录、同源和 CSRF。用户二次确认后才传 `check: true`。为本次改动生成 `requestId`（UUID），重试沿用原编号和参数。

```js
room.owner({
  op: 'configureMac', id: requestId, check: true,
  step: settings.deviceRevision, value: { selection }
})
```

## 核对结果与回退

提交后刷新 `settings.change?.state`。[房间设置](CONFIG.md)的 `selectionMinutes` 控制请求有效期。

| 状态 | 下一步 |
|---|---|
| `pending` / `deferred` | 等待设备处理，避免重复提交 |
| `applied` | 设备已保存，再核对新会话 |
| `expired` / `rejected` / `conflict` | 刷新快照，核对选项和修订号 |

新会话中，确认 `currentRevision === deviceRevision`，且 `current` 的提供方、模型和指定推理强度与选择一致。跟随默认时也要回读到可用模型。要回退，用最新修订号提交原选项，或将 `selection` 设为 `null` 跟随默认。

模型列表暂时不可用时，切换请求在有效期内等待下次同步，已确认的选择仍可使用。若同一配对的本地设置丢失或回退，接收器会暂停领取新任务。先核对配对地址和状态目录，恢复该配对最新的设置文件。已有任务结束后再重启接收器并检查回执。

[服务端](plugin/src/server/device-settings.mjs)仅保留当前配对快照。[接收器](plugin/src/worker/mac-settings.mjs)按配对保存偏好及最近写入回执。日志勿记密钥或提供方对象。

运行 `node --test test/device-settings.test.mjs test/mac-settings.test.mjs` 验证。
