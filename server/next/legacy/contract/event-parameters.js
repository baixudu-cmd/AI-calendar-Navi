// 创建事件的共用 Schema 字段，供单条、批量和组合创建工具使用。
export const EVENT_REQUIRED = ["title", "date", "startTime"];
export const EVENT_PROPERTIES = {
    title: { type: "string" },
    periodContextId: { type: "string", description: "只在本轮省略时段时引用最近一轮真实单日完整查询的conversation.turns.id；仅继承原文唯一时段，不继承旧钟点，不能与continuationId混用。" },
    continuationId: { type: "string", description: "仅用于补全conversation.pending中的真实事项编号；执行前由服务解析。" },
    date: { type: "string", format: "date" },
    startTime: { type: "string", format: "time" },
    startTimeEvidence: { type: "string" },
    endTime: { type: "string", format: "time" },
    endDate: { type: "string", format: "date", description: "跨日结束时必须提供实际结束日期。" },
    location: { type: "string" },
    reminderMinutes: { description: "提前提醒的分钟数；0表示关闭。到点提醒请使用reminderAtStart:true。", anyOf: [{ type: "number" }, { type: "array", items: { type: "number" }, maxItems: 3 }] },
    reminderAtStart: { type: "boolean", description: "true表示在开始时刻提醒，与reminderMinutes:0关闭提醒不同。" },
    sourceIds: { type: "array", items: { type: "string" } },
    notes: { type: "string" },
};
// 时间证据由运行时 guard 检查；到点提醒允许引用状态中的结构化时间。
export function eventParameters(required = EVENT_REQUIRED) {
    return { type: "object", required: [...required], properties: { ...EVENT_PROPERTIES } };
}
// 检查新组合工具的事件字段形状；具体日期和时间证据仍由原合同和 guard 校验。
export function hasValidEventParameterShape(value) {
    return Object.entries(value).every(([key, field]) => {
        if (!Object.hasOwn(EVENT_PROPERTIES, key))
            return false;
        if (key === "reminderAtStart")
            return typeof field === "boolean";
        if (key === "sourceIds")
            return Array.isArray(field) && field.every((item) => typeof item === "string" && item.trim().length > 0);
        if (key === "reminderMinutes") {
            const valid = (item) => typeof item === "number" && Number.isInteger(item) && item >= 0;
            return valid(field) || (Array.isArray(field) && field.length > 0 && field.length <= 3 && field.every(valid));
        }
        return typeof field === "string" && field.trim().length > 0;
    });
}
