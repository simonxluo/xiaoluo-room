# 单房间 WebSocket 中继

独立进程，无需在中继机器安装客户端。一个房间只运行一个实例，使用本机 SQLite（WAL 模式），保留最新 2000 条消息。WSS 只保护传输，数据库和中继都能看到明文。不要将数据库、密钥或日志提交到版本库。

## 构建与本地运行

Linux / macOS，Go 1.23+、CGO 和 C 编译器。SQLite 已随驱动提供。以下命令从本目录执行：

```sh
go test -race ./...
go vet ./...
CGO_ENABLED=1 go build -trimpath -o room-relay .
export ROOM_MAC_TOKEN="$(openssl rand -hex 32)"
export ROOM_SERVER_TOKEN="$(openssl rand -hex 32)"
./room-relay
```

上面生成的密钥只用于临时测试。正式运行需独立生成并保存两份不同的随机密钥（各 32–512 个可见 ASCII 字符，推荐各 32 随机字节转 hex）。中继设置两者，各客户端后端只持有属于自己的密钥。不要将密钥提供给浏览器或放入 URL。泄露时更换相应密钥并重启中继和对应客户端。

- `ROOM_ADDR` 默认 `127.0.0.1:8799`，明文 WS 只用于回环地址。
- `ROOM_DB` 默认工作目录的 `room.db`，父目录需存在且可写。限制目录权限为 0700，保护数据库及其 `-wal` 和 `-shm` 文件。保留上限不是安全擦除承诺。

## Linux 服务示例

创建无登录权限的 `room-relay` 系统用户与同名组，将构建产物安装到 `/usr/local/bin/room-relay`。用 root 创建 `/etc/room-relay.env`（0600），每行一个 `KEY=value`，填入两个 token 变量，勿使用 `export`。将下列单元保存为 `/etc/systemd/system/room-relay.service`：

```ini
[Unit]
Description=Room WebSocket relay
After=network.target

[Service]
User=room-relay
Group=room-relay
EnvironmentFile=/etc/room-relay.env
StateDirectory=room-relay
StateDirectoryMode=0700
WorkingDirectory=/var/lib/room-relay
ExecStart=/usr/local/bin/room-relay
Restart=on-failure
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

执行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now room-relay`。防火墙不要开放 8799。

## nginx WSS

域名解析到反代，替换域名和证书路径。将配置放在 nginx 的 `http` 上下文内：

```nginx
limit_req_zone $binary_remote_addr zone=room_ws:10m rate=2r/s;
server {
    listen 443 ssl;
    server_name room.example.org;
    ssl_certificate /etc/letsencrypt/live/room.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/room.example.org/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    location = /ws {
        limit_req zone=room_ws burst=10 nodelay;
        proxy_pass http://127.0.0.1:8799;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header Authorization $http_authorization;
        proxy_buffering off;
        proxy_read_timeout 90s;
        proxy_send_timeout 90s;
        access_log off;
    }
    location / { return 404; }
}
```

用 `sudo nginx -t && sudo systemctl reload nginx` 校验并重载。`curl -i https://room.example.org/ws` 未携带凭据应返回 401。客户端连接 `wss://room.example.org/ws?since=0`，启用证书验证。不要记录 Authorization 或开启带敏感请求头的调试日志。

## 协议

后端发起 `/ws?since=N`，仅通过 `Authorization: Bearer <token>` 认证，不带 Origin。`since` 为非负整数，省略视为 0。按 id 升序回放保留范围内 `id > since` 的消息，随后返回 `ready`，其中 `seq` 为快照最新序号（空库为 0）。之后推送实时消息。

```json
{"type":"ready","seq":0}
{"type":"send","text":"hello","nonce":"dd2ecf35-5b92-462d-bc49-e2197be60815"}
{"type":"message","id":1,"who":"mac","text":"hello","t":1750000000000,"nonce":"dd2ecf35-5b92-462d-bc49-e2197be60815"}
{"type":"error","code":"invalid_nonce"}
```

客户端只发 `send` 文本帧。正文为非空白 UTF-8，最多 8192 字节。每条新消息生成 UUID；重试沿用原 nonce。服务端根据凭据决定 `mac` 或 `server`，写库成功后广播给所有连接（含发送方），时间为 Unix 毫秒。在最近 2000 条内重复的身份 + nonce 只向重试连接回显原消息，不重新广播；过期后无法去重。客户端按 id 去重并保存最大已处理序号，重连使用此序号，历史缺口无法补齐。

错误码为 `invalid_message`、`invalid_nonce`、`invalid_text`、`storage`。限制最多 8 个连接；每连接每秒窗口最多 32 条，单个 JSON 最多 50176 字节。超限、队列积压超过 64 条或单次写超过 10 秒会断开。每 25 秒发送 ping，75 秒未收到 pong 断开。断线后以退避方式重连。

## 协议 2 兼容

新客户端可在握手时声明 `X-Room-Protocol: 2`。中继在原有 ready 帧增加 protocol=2 和经过令牌认证的 role。未声明时保持原有帧。协议 2 客户端还可带上 `X-Room-Window: 100`，只发送最近 100 条内晚于 since 的消息，限制慢连接的首屏流量。插件发现断点早于此窗口时会提示缺口。回放使用有期限的 SQLite WAL 只读快照，逐条写出，避免为每个客户端预先复制整段历史。重放时仍按原来的顺序排队实时事件，慢连接超限会断开，客户端从接收编号重连。
