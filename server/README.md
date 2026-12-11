# Navi 微信服务端

微信消息经 [通道](next/channels/) 进入对应账号的会话。Navi 从日历读取日程，核对要改的场次，执行后保存结果。提醒、早晚报和日历复制可以单独运行。

## 在本机试跑

使用 Node.js 24 和 npm。在仓库根目录执行以下命令。

```sh
npm ci
npm --prefix server ci
npm --prefix server test
NAVI_PORT=0 npm --prefix server start
```

打开终端打印的本机 `/health` 地址。按 Ctrl+C 退出。演示进程在系统临时目录使用独立的文件仓库，每次启动都会新建一个目录。测试使用合成账号和日历。演示模式只验证本机服务和队列能否启动，实际对话需要配置模型、账号和日历。

## 启动自托管服务

从源码部署时，先在仓库根目录构建，再用现有私有配置启动。将 `NAVI_CONFIG` 设为仓库外的配置文件绝对路径。该文件的 `legacyDirectory` 应指向本次构建生成的 `server/next/legacy/`。

```sh
npm ci
npm --prefix server ci
npm run build:runtime
npm --prefix server start -- --config "$NAVI_CONFIG"
```

如果安装包已经包含构建后的 `server/next/legacy/` 目录，部署机器只需要安装服务端运行依赖。以下配置示例适合单机开发，请将路径换成本机路径。

```json
{
  "version": 1,
  "role": "combined",
  "http": { "host": "127.0.0.1", "port": 3000 },
  "repository": { "type": "file", "directory": "/srv/navi-data/records" },
  "secretsDirectory": "/srv/navi-data/secrets",
  "legacyDirectory": "/srv/navi/server/next/legacy",
  "model": { "envFile": "/srv/navi-private/model.env" },
  "queue": { "intervalMs": 1000, "wechatDebounceMs": 2500 }
}
```

在模型配置文件中填入 `MODEL_BASE_URL` 和 `MODEL_API_KEY`。模型网关支持 HTTPS 或本机回环地址。凭据文件只允许所属用户读取，文件权限可设为 600。微信通道按接收账号读取签名配置，配置方法见 [微信接入](openclaw-weixin/README.md)。

如果沿用已有的飞书授权和 OpenClaw 发送器，使用 [宿主入口](next/deployment/owner-host.mjs)。它从第二个私有文件读取日历绑定、发送器路径和个人历史目录。

```sh
node next/deployment/owner-host.mjs --config "$NAVI_CONFIG" --host-config "$NAVI_HOST_CONFIG"
```

多进程部署可以将 `role` 分别设为 `api`、`chat-worker`、`notification-worker` 和 `sync-worker`。各进程使用同一套账号和仓库配置。使用 PostgreSQL 时，管理员先按 [schema.sql](next/persistence/schema.sql) 建表，再配置 `repository.type` 和 `repository.configFile`。提醒、早晚报、接入页面和复制任务都有独立开关。完整字段见 [配置校验](next/runtime/config.mjs)。

通知工作者默认在个人日历当地时间凌晨 3 点整理日程经验，错过时会在当天补跑。可以用 `memoryDream.localHour` 改小时，或用 `memoryDream.enabled: false` 关闭。

微信桥接器可用现有 ChatGPT 网关识图，私有 `media.vision` 填 `url`、`model` 和 `tokenFile`。符合大小和尺寸限制的 JPG、PNG 直接发给模型。微信附带的语音转写交给日程模型，缺少转写时可选配 `media.speech` 和支持 `/audio/transcriptions` 的语音服务。`silkModule` 可指定兼容的微信语音解码模块。只有明确开启 `localOcrFallback` 才调用本机 OCR。

需要按会话隔离模型缓存统计时，在该模型来源配置 `requestOptions.promptCacheKey: true`。Navi 为已授权的同一租户、个人和会话使用同一个不可读摘要。启用前应先更新模型网关和工作区服务，旧入口可能拒绝或忽略新字段。

微信连发默认等 700 毫秒，再合并同一会话内连续收到的纯文字。完整的单日查询和时刻明确的独立长句可以跳过这段等待。语音、图片、命令和确认分别处理。可以在运行配置的 `queue.wechatDebounceMs` 填 `0` 关闭。分开运行 API 和聊天工作进程时，两处用相同配置。更新后重启 Navi 和加载微信入口的 OpenClaw 进程。

使用 `combined` 时，HTTP 接口仍先接收经过签名验证的微信消息，再由同一进程里的聊天工作者领取。提醒和同步各有扫描任务。运维计划应为 `combined` 保留一项运行角色，并把聊天、通知、同步三类心跳都指向承载该角色的服务。

## 源码位置

| 功能 | 入口 |
| --- | --- |
| 消息接收、会话和任务分发 | [channels](next/channels/)、[runtime](next/runtime/)、[core](next/core/) |
| 模型选择、工具参数、日程操作、追问和记忆 | [agent](next/agent/)、[共用模块源码](../src/) |
| 账号绑定、日历设置、个人日历和复制 | [identity](next/identity/)、[portal](next/portal/)、[hosted-calendar](next/hosted-calendar/)、[sync](next/sync/) |
| 飞书、CalDAV、微软日历和日历文件 | [connectors](next/connectors/)、[calendar-connectors](calendar-connectors/) |
| 提醒、送达核对和运维 | [notifications](next/notifications/)、[delivery](next/delivery/)、[operations](next/operations/) |
| 模型网关与授权、共享工作区 | [model-gateway.mjs](model-gateway.mjs)、[chatgpt](chatgpt/)、[workspace-v2](workspace-v2/) |

`npm run build:runtime` 将 [共用模块源码](../src/) 编译到 `dist/runtime/`，再将 [清单](../scripts/navi-shared-modules.json) 中的模块放入 `next/legacy/`。这个目录只包含构建产物。更新共用模块后重新构建，再启动服务。
