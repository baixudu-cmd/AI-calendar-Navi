# 2026 年 12 月 10 日的历史补丁

当前版本已包含这些改动。请直接从 [server/](../../../server/README.md) 安装和运行。下面的步骤仅用于在旧版本上重现当时的改动。

这份源码补丁对应 2026 年 12 月 9 日的微信服务端候选版本。它保存多事项续办和按时长选择日程的改动。当前提交用于隔离验收。

在包含 next 和 calendar-connectors 的服务端副本中应用。先运行 `git apply --check /path/to/server.patch`，成功后再运行 `git apply /path/to/server.patch`。manifest.json 记录每个文件修改前后的 SHA-256，新文件的 before 为 null。仓库根目录的 TypeScript 应用和微信服务端副本使用不同的目录结构。

应用到隔离副本后，设置 NAVI_RUNTIME_ROOT 为该副本的绝对路径，在本目录运行 `node --test checks/*.check.mjs`。这些开发测试使用内存日历和合成账户。微信实际模型验收另行记录。
