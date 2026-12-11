# Legacy Isolation

> 这份文档记录早期 TypeScript 服务的设计。当前微信服务的配置和启动方法见仓库内的 server/README.md。

本文档定义新版 AI 日程助手与旧系统的隔离边界。

## 目录边界

- 旧目录：由本机 `NAVI_LEGACY_RUNTIME_PATH` 指定。
- 新目录建议：独立的 `minical-agent` 运行目录。

旧目录只读，不删除、不移动、不迁移业务代码。新版必须在独立目录运行。

## 白名单复用

只允许复用以下能力的接入方式和运行经验，不允许自动复制旧密钥、旧 provider 配置、旧飞书 token/OAuth 配置或旧系统 `.env`：

- OpenClaw / 小龙虾底座。
- 微信入口绑定能力。
- 模型 / API 通道。
- 飞书日历 API、个人 OAuth、安全 env。
- 旧失败案例的语义题目。

## 禁止继承

新版禁止继承以下内容：

- 旧 `navi-core`。
- 旧 prompt。
- 旧状态恢复函数。
- 旧 100 轮压测框架。
- Seed / Trigger / 截图 / 长期记忆 / 自动排期。
- 为兼容旧字段写 adapter。

## 验收方式

- 新版代码不 import 旧系统或 `navi-core`。
- 健康检查能发现旧业务引用。
- README 明确 Phase 1 不触碰旧真实运行端。
- 真实 token 只放本机安全环境或 `.env`，不提交 Git。
