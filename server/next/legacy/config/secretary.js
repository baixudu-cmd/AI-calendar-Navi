// 历史秘书上下文的读取预算；真实账户和日历地址仍由现有配置提供。
export const SECRETARY_HISTORY_POLICY = Object.freeze({ historyDays: 180, refreshMs: 24 * 60 * 60 * 1000, retryMs: 60 * 60 * 1000, maxEvents: 2000, maxBytes: 2 * 1024 * 1024 });
