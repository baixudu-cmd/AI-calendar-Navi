# Navi 微信服务端

微信消息经 [通道](next/channels/) 进入对应账号的会话。Navi 从日历读取日程，核对要改的场次，执行后保存结果。提醒、早晚报和日历复制可以单独运行。

## 在本机试跑

使用 Node.js 24 和 npm。在仓库根目录执行以下命令。

```sh
cd server
npm ci
npm test
NAVI_PORT=0 npm start
```

打开终端打印的本机 `/health` 地址。按 Ctrl+C 退出。演示进程在系统临时目录使用独立的文件仓库，每次启动都会新建一个目录。测试使用合成账号和日历。演示模式只验证本机服务和队列能否启动，实际对话需要配置模型、账号和日历。

## 启动自托管服务

在 `server/` 下执行 `npm start -- --config "$NAVI_CONFIG"`。将 `NAVI_CONFIG` 设为仓库外的配置文件绝对路径。下面的配置适合单机开发，请将所有示例路径换成本机路径。

```json
{
  "version": 1,
  "role": "combined",
  "http": { "host": "127.0.0.1", "port": 3000 },
  "repository": { "type": "file", "directory": "/srv/navi-data/records" },
  "secretsDirectory": "/srv/navi-data/secrets",
  "legacyDirectory": "/srv/navi/server/next/legacy",
  "model": { "envFile": "/srv/navi-private/model.env" },
  "queue": { "intervalMs": 1000 }
}
```

在模型配置文件中填入 `MODEL_BASE_URL` 和 `MODEL_API_KEY`。模型网关支持 HTTPS 或本机回环地址。凭据文件只允许所属用户读取，文件权限可设为 600。微信通道按接收账号读取签名配置，配置方法见 [微信接入](openclaw-weixin/README.md)。

如果沿用已有的飞书授权和 OpenClaw 发送器，使用 [宿主入口](next/deployment/owner-host.mjs)。它从第二个私有文件读取日历绑定、发送器路径和个人历史目录。

```sh
node next/deployment/owner-host.mjs --config "$NAVI_CONFIG" --host-config "$NAVI_HOST_CONFIG"
```

多进程部署可以将 `role` 分别设为 `api`、`chat-worker`、`notification-worker` 和 `sync-worker`。各进程使用同一套账号和仓库配置。使用 PostgreSQL 时，管理员先按 [schema.sql](next/persistence/schema.sql) 建表，再配置 `repository.type` 和 `repository.configFile`。提醒、早晚报、接入页面和复制任务都有独立开关。完整字段见 [配置校验](next/runtime/config.mjs)。

## 源码位置

| 功能 | 入口 |
| --- | --- |
| 消息接收、会话和任务分发 | [channels](next/channels/)、[runtime](next/runtime/)、[core](next/core/) |
| 模型选择、工具参数、日程操作、追问和记忆 | [agent](next/agent/)、[legacy](next/legacy/) |
| 账号绑定、日历设置、个人日历和复制 | [identity](next/identity/)、[portal](next/portal/)、[hosted-calendar](next/hosted-calendar/)、[sync](next/sync/) |
| 飞书、CalDAV、微软日历和日历文件 | [connectors](next/connectors/)、[calendar-connectors](calendar-connectors/) |
| 提醒、送达核对和运维 | [notifications](next/notifications/)、[delivery](next/delivery/)、[operations](next/operations/) |
| 模型网关与授权、共享工作区 | [model-gateway.mjs](model-gateway.mjs)、[chatgpt](chatgpt/)、[workspace-v2](workspace-v2/) |

微信服务直接加载 `next/legacy/` 下的 JavaScript 业务代码。仓库根目录的 [TypeScript 应用](../src/) 供独立入口和兼容桥接使用。需要该应用时，在仓库根目录运行 `npm ci` 和 `npm run build:runtime`，产物位于 `dist/runtime/`。两个入口分别维护，编译根目录应用时请保留微信服务自己的业务目录。
