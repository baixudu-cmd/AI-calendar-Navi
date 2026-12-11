// 日历与规划能力的有界默认值，供工具合同、重复冲突检查和提醒队列共同读取。
export const CALENDAR_CAPABILITIES = Object.freeze({
    recurringConflictDays: 90,
    recurringReminderDays: 60,
    recurringReminderGraceMinutes: 5,
    maxRecurringSeries: 100,
    maxPlanDays: 7,
    maxPlanTasks: 20,
    maxPlanParts: 100,
});
