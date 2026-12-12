# Navi Calendar

简体中文 | [English](README.en.md)

微信服务与独立应用逐步共用 [src/](src/) 的日历业务代码。微信接入、消息队列和运行配置见 [微信服务端](server/README.md)。

[![Tests](https://img.shields.io/badge/tests-run%20locally-blue)](#测试)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue)](https://www.typescriptlang.org/)
[![Runtime](https://img.shields.io/badge/runtime-Node.js%2020%2B-339933)](https://nodejs.org/)
[![OpenClaw](https://img.shields.io/badge/OpenClaw-supported-111827)](docs/openclaw/install-and-debug.md)

Navi Calendar 是一个可自托管的 AI 日程助手。它可以通过自然语言接收日程创建、查询、修改、删除、提醒和排程请求，并通过受控工具执行到日历系统。

Navi 会先核对日历再回复。除微信刚建单场的快速撤回外，删除、处理冲突和采纳排期建议都需要确认。

## 功能

- 自然语言创建单个或多个日程。
- 创建每天或每周重复的日程，也支持重复提醒。
- 查询、修改和删除日程，按日期、标题或编号删除都先预览。
- 把未确定时间的事项放入待推进收件箱。
- 基于日历空档生成排程候选，支持多个推荐位。
- 支持早报、晚报、状态总览和设置总结。
- 微信里连着发的文字可以一起处理。发“查看待办”可以看到全部事项，早晚报里也会列出。
- 支持默认提醒、指定时间提醒和开始时提醒。
- 支持图片或截图 OCR 文本进入同一套日程理解流程。
- 支持本地记忆整理，用于改进后续排程推荐。

完整产品说明见 [docs/product-manual.md](docs/product-manual.md)。

## Quick Start

以下命令运行独立应用。微信服务端有[单独的启动步骤](server/README.md)。

```bash
git clone https://github.com/baixudu-cmd/AI-calendar-Navi.git
cd AI-calendar-Navi
npm ci
cp .env.example .env
cp config/settings.example.json config/settings.local.json
npm run health
npm test
```

没有配置模型、日历和消息入口时，live 命令会安全失败。这是预期行为。先跑通本地测试，再接入真实服务。

## OpenClaw Setup

Navi 可以把 OpenClaw 作为消息转发层：

```text
WeChat / OpenClaw
  -> Navi shadow route
  -> model-first decision
  -> tool contract
  -> calendar / inbox / scheduler / reminder
```

本地 smoke：

```bash
npm run agent:shadow-server

OPENCLAW_SHADOW_URL=http://127.0.0.1:37891/calendar-agent/shadow \
OPENCLAW_SHADOW_SECRET=<same-as-WECHAT_ENTRY_SECRET> \
OPENCLAW_SHADOW_TEXT="明天下午三点讨论旅行计划" \
npm run openclaw:shadow-caller-smoke
```

完整接入说明见 [docs/openclaw/install-and-debug.md](docs/openclaw/install-and-debug.md)。

## 配置

Navi 使用两层配置：

- `.env`：密钥、外部服务 ID、上线写入开关。
- `config/settings.local.json`：非密钥产品设置，例如默认提醒时间、状态文件路径、早晚报开关和排程候选数量。

本地配置文件不会进入 Git。公开仓库只提供：

- `.env.example`
- `config/settings.example.json`

## 架构

```text
message input
  -> entry guards
  -> model decision
  -> tool-contract validation
  -> agent-api orchestration
  -> calendar-api / seed-lite / scheduler / reminder / memory
  -> short reply
```

核心原则：

- Navi 在微信里可以同时查几天的日历、待办和习惯，再按查到的结果处理一次请求。日常对话使用固定的 16 个工具。复杂排期、低频操作或参数核对失败时，可在原请求的预算内转入扩展处理。
- 微信连发默认等 700 毫秒。完整的单日查询和部分日期、钟点齐全的长句可以跳过合并等待。每条消息按原编号去重。耗时较长的请求可以收到一条进度消息。
- 微信把过期、今天要办的事排在前面，接着列出有日期和没定日期的事。可以用刚看到的编号完成或调整待办。晚报会从五天没动的事里挑一件，问你还要不要留着。
- 设置了具体时间的待办可以到点发微信提醒。收到后可以回“搞定了”划掉，或者回“晚半小时再提醒”。早晚报会先说日程节奏，再列出起止时间、地点及真正存在的冲突。
- 新建日程撞会时，Navi 可以列出当天已核对的替代空档。选定后会再次读取日历。
- 会面只缺几点开始时，Navi 会先查那天的空档。也可以请它写一段约时间的话，复制给对方。
- 粘贴会议邀请可以记下主题、会议号和入会信息。会前提醒能带上已核对的密码、链接或一件相关待办。
- 可以撤回刚完成的一次日程修改。明确要求删掉刚建的单场，五分钟内回读原日历且内容一致才直接撤回。查询、改期、重复和批量日程仍要确认。
- 转发协商记录或聊天截图时，Navi 只整理最后谈妥的约定。图片先预览。语音能一次交代单场改期、记待办和设提醒。
- 待办可以按编号或唯一标题转为具体时间的日程。日历写入成功后才划掉待办。相邻线下地点不同且间隔不足 45 分钟时会提示赶路。
- 周末早上没有日程和紧急待办时默认不打扰。个人简报设置 `quietWeekendMorning` 可以关闭此功能。周日晚报可附下周概览。
- 日程可以按月或按年重复。Navi 每天凌晨整理日程经验，已确认的习惯可以用于排期。
- 微信一张截图可以预览最多五场，确认时能只加指定场次，也可以顺口改开始时间。语音缺少微信转写时，可以配置云端转写。
- 工具合同校验通过后才允许执行。
- 创建、修改、删除是否成功，以日历 API 结果为准。
- 删除、冲突处理和排程推荐都有确认边界。
- 本地记忆只作为推荐参考，不自动写日历。

更多结构说明见 [ARCHITECTURE.md](ARCHITECTURE.md) 和 [docs/api/capability-apis.md](docs/api/capability-apis.md)。

## 方案检索记录

2026-12-12 查阅了 [Skills 目录](https://skills.sh/) 和 [Nextcloud Calendar](https://github.com/nextcloud/calendar)。本轮需要复用微信会话绑定、日历回执和待办存储，继续使用现有服务，未增加外部技能或日历进程。

## 测试

```bash
npm test
npm run typecheck
```

在项目根目录运行 `npm ci` 安装编译依赖，再运行 `npm --prefix server ci` 和 `npm --prefix server test`。微信服务的测试会先从 `src/` 构建业务模块。源码部署需要运行 `npm run build:runtime`，见[微信服务说明](server/README.md)。

## 发布到 GitHub

维护者在私有工作区使用 `npm run public:export` 导出公开文件。直接克隆这个仓库就能安装和测试。发布范围见 [PUBLICATION.md](PUBLICATION.md)。

## Public Boundary

可以公开：

- `src/`
- `server/`
- `tests/`
- README / ARCHITECTURE / PUBLICATION
- `.env.example`
- `config/settings.example.json`
- `ops/launchagents/` 中的占位符样例
- `scripts/run-memory-dream-launchagent.sh`
- `scripts/run-proactive-launchagent.sh`
- 公开文档和 GitHub Issue 模板

不要公开：

- `.env`
- `config/settings.local.json`
- 本地状态、日志、运行目录、账号 ID、联系人 ID、token、消息记录
- 私有部署记录和机器路径
