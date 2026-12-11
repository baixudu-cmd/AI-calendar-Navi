// 对话编排预算集中定义，避免一次业务请求变成无界模型或工具循环。
export const DIALOGUE_LIMITS = Object.freeze({ maxOperations: 4, maxCreatedEvents: 5, maxExtraReads: 1, maxReviewDays: 31, maxReplyModelCalls: 2 });
