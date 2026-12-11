<!-- 这个文件声明每日记忆整理任务的输入、输出和禁止行为，避免后台记忆越权。 -->
# Memory Dream Manifest

> 这份文档记录早期 TypeScript 服务的设计。当前微信服务的配置和启动方法见仓库内的 server/README.md。

## 入口

`npm run live:memory-dream`

## 允许读取

- `MEMORY_DREAM_STATE_FILE` 指向的本地 memory dream 文件，默认 `state/memory-dream.json`。
- `MEMORY_DREAM_SEED_FILE` 或 `SEED_LITE_STATE_FILE` 指向的 Seed Lite 文件，默认 `state/seed-lite.json`。
- 运行时间参数：`MEMORY_DREAM_NOW`、`MEMORY_DREAM_SINCE`、`MEMORY_DREAM_LOOKBACK_HOURS`。

## 允许写入

- 只允许写回 `MEMORY_DREAM_STATE_FILE` 指向的本地 memory dream 文件。
- 只允许写入 observation 归纳、entry 分层状态、排程候选、排程偏好、排程感知 metadata 和 dream run 记录。
- 排程感知 metadata 只能包含目标日期、偏好时间、偏好时段、预计时长和来源原因码。

## 禁止行为

- 不发微信。
- 不写日历。
- 不读取屏幕、截图、浏览器、桌面窗口或任意后台应用。
- 不读取旧 Navi / tracklog-agent 记忆。
- 不读取密钥、OAuth token 或任意未声明文件。
- 不把整理后的记忆注入模型主 prompt。
- 不自动排期；排程候选和排程感知 metadata 只能作为后续推荐输入，排程偏好只能影响推荐顺序，不能直接写入日历。

## 当前用途

P34 之后，Seed Lite 待推进事项里的 `targetDate` / `reminderAt` 会被整理成结构化排程感知 metadata，供“帮我安排一下”这类推荐位生成使用。它不影响创建、查询、修改、删除日程的主链路，也不会自动创建日程。
