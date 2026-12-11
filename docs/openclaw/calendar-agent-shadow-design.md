# OpenClaw Shadow 接入设计

> 这份文档记录早期 TypeScript 服务的设计。当前微信服务的配置和启动方法见仓库内的 server/README.md。

## 目标

未来 OpenClaw 独立 Calendar Agent 只把微信消息转发到 `navi-calendar` 的受控 shadow route，日历业务、模型判断、状态和去重都留在 `navi-calendar`。

## 当前入口

本阶段已经提供本机 HTTP shadow route：

```text
POST http://127.0.0.1:37891/calendar-agent/shadow
```

启动命令：

```bash
npm run agent:shadow-server
```

它仍然只面向 Mac mini 本机调用，真实 OpenClaw / 微信 route 尚未绑定。Mac mini 本地 smoke 已验证：模型、飞书测试日历、状态和去重都由 `navi-calendar` 服务端持有，调用方只传最小 payload。

## 不做

- 不真接微信，不绑定真实 OpenClaw / 微信 route。
- 不改写 OpenClaw 运行配置。
- 不写真实飞书日历。
- 不迁移旧 `tracklog-agent` 代码、prompt、状态恢复或测试框架。
- OpenClaw 调用方不能注入 `decisionClient`、`calendar`、`state` 或 `seenMessageIds`。

## 调用关系

```mermaid
flowchart LR
  W["微信消息"] --> O["OpenClaw 独立 Calendar Agent"]
  O --> R["controlled shadow route"]
  R --> A["Calendar Agent API Bridge"]
  A --> M["模型 decision client"]
  A --> S["短期状态和去重"]
  A --> C["calendar-api"]
  C --> F["飞书测试日历 adapter"]
```

## 职责分工

| 模块 | 负责什么 | 不负责什么 |
|---|---|---|
| OpenClaw 独立 Calendar Agent | 接收微信消息、识别是否交给日程助手、转发最小 payload | 不做日历业务、不拼飞书参数、不注入模型或日历依赖 |
| controlled shadow route | 校验 secret、接收文本和消息元信息、调用固定依赖的 handler | 不读取旧 OpenClaw 配置、不暴露内部依赖 |
| Calendar Agent API Bridge | 调模型、跑动作合同、执行日历 API、维护状态和重复消息集合 | 不绑定微信 route |
| `calendar-api` | 执行确定性的创建、查询、修改和受控删除能力 | 不做自然语言判断 |
| 飞书 adapter | 只在测试日历 gate 通过后写入飞书 | 不绕过 `calendar-api` |

## Request Payload

OpenClaw 未来只能传这些字段：

```json
{
  "text": "明天下午三点见张总",
  "messageId": "wechat_msg_20260508_001",
  "requestId": "openclaw_calendar_20260508_001",
  "secret": "runtime_secret_from_env"
}
```

字段含义：

- `text`：微信文字或语音转写后的文本。
- `messageId`：微信侧消息 ID，用于去重。
- `requestId`：本次链路 ID，用于排查。
- `secret`：入口密钥，只从运行环境注入，不写入仓库或日志。

## Response Payload

`navi-calendar` 返回给 OpenClaw 的最小结果：

```json
{
  "ok": true,
  "reply": "已创建：见张总",
  "actionType": "create_event",
  "requestId": "openclaw_calendar_20260508_001"
}
```

OpenClaw 只需要把 `reply` 发回微信，并把 `requestId`、`messageId`、`actionType` 记入脱敏日志。

## Mac mini Smoke 结果

2026-05-08 已在 Mac mini 新目录启动本机 shadow server，并向 `http://127.0.0.1:37891/calendar-agent/shadow` 发送本地请求。结果返回受控日程回执，没有泄露入口密钥；如果产生写入，写入目标只允许是专用飞书测试日历 `Navi Calendar Smoke Test`。

## Rollout Gates

真实 route binding 之前必须按顺序通过：

1. `npm run live:env-doctor`
2. `npm run agent:model-smoke`
3. `npm run live:feishu-smoke`
4. `npm run agent:shadow-smoke`
5. 在 OpenClaw 里只接 shadow route，先不接主日历。
6. shadow 日志稳定后，再评估是否接真实微信入口。

任何一步失败都停在当前 gate，不继续扩大接入范围。

## 失败处理

| 场景 | 处理 |
|---|---|
| wrong secret | 在进入模型和日历前拒绝，返回失败回执 |
| duplicate message | 在进入模型和日历前拒绝，避免重复写日程 |
| model failure | 返回追问或失败回执，不写日历 |
| calendar failure | 只按日历 API 真实失败返回，不假装成功 |
| timeout | OpenClaw 返回稍后再试，`navi-calendar` 记录 requestId 方便排查 |

## 可观测性

日志只允许记录：

- `requestId`
- `messageId`
- `actionType`
- `ok`
- 脱敏错误类型

日志禁止记录：

- `secret`
- `MODEL_API_KEY`
- 小米 provider key
- 飞书 app secret / tenant token
- 用户完整历史上下文

## 当前状态

本阶段已经完成本机 HTTP shadow route 和 Mac mini 本地 smoke。真实微信和 OpenClaw route 仍未绑定；真实主日历仍未接入。
