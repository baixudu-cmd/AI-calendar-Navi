// 工具调用适配器：把已校验工具调用转成现有 CalendarAction 兼容执行链路。
// 转换为现有动作合同；删除工具只发起待确认状态，不直接执行。
export function toolCallToCalendarAction(call) {
    switch (call.toolName) {
        case 'assistant.manage_memory': return { type: 'manage_memory', ...call.arguments };
        case 'assistant.confirm_memory': return { type: 'confirm_memory', ...call.arguments };
        case "assistant.review_agenda": return { type: "review_agenda", ...call.arguments };
        case "assistant.reply": return { type: "conversation_reply", ...call.arguments };
        case "assistant.compose_turn": return { type: "compose_turn", actions: call.arguments.actions };
        case "calendar.create_event":
            return { type: "create_event", event: call.arguments };
        case "calendar.create_recurring_event":
            return { type: "create_recurring_event", event: call.arguments };
        case "calendar.create_reminder":
            return { type: "create_event", event: call.arguments };
        case "calendar.create_events":
            return { type: "create_events", events: call.arguments.events };
        case "calendar.create_and_clarify":
            return { type: "create_and_clarify", events: call.arguments.events, clarification: call.arguments.clarification };
        case "calendar.create_and_propose_schedule":
            return {
                type: "create_and_propose_schedule",
                events: call.arguments.events,
                ...(call.arguments.date ? { date: call.arguments.date } : {}),
                items: call.arguments.items,
                ...(call.arguments.preferredStartTime ? { preferredStartTime: call.arguments.preferredStartTime } : {}),
                ...(call.arguments.preferredEndTime !== undefined ? { preferredEndTime: call.arguments.preferredEndTime } : {}),
                ...(call.arguments.preferredWindow ? { preferredWindow: call.arguments.preferredWindow } : {}),
                ...(call.arguments.optionCount ? { optionCount: call.arguments.optionCount } : {}),
            };
        case "calendar.analyze_schedule":
            return { type: "analyze_schedule", ...call.arguments };
        case "calendar.list_events":
            return { type: "list_events", ...call.arguments };
        case "calendar.update_event":
            return { type: "update_event", target: call.arguments.target.kind === 'context_event' ? call.arguments.target : toEventReference(call.arguments.target), patch: call.arguments.patch, ...(call.arguments.adjustment ? { adjustment: call.arguments.adjustment } : {}) };
        case "calendar.update_and_create_events":
            if (call.arguments.recoveryId)
                return { type: "update_and_create_events", recoveryId: call.arguments.recoveryId, ...(call.arguments.target ? { target: call.arguments.target.kind === 'context_event' ? call.arguments.target : toEventReference(call.arguments.target) } : {}) };
            return {
                type: "update_and_create_events",
                updates: call.arguments.updates.map((update) => ({ target: update.target.kind === 'context_event' ? update.target : toEventReference(update.target), patch: update.patch, ...(update.adjustment ? { adjustment: update.adjustment } : {}) })),
                events: call.arguments.events,
            };
        case "calendar.plan_range": return { type: "plan_range", ...call.arguments };
        case "calendar.confirm_plan": return { type: "confirm_plan", ...call.arguments };
        case "calendar.propose_schedule":
            return {
                type: "propose_schedule",
                ...(call.arguments.date ? { date: call.arguments.date } : {}),
                items: call.arguments.items,
                ...(call.arguments.autoCreate !== undefined ? { autoCreate: call.arguments.autoCreate } : {}),
                ...(call.arguments.preferredStartTime ? { preferredStartTime: call.arguments.preferredStartTime } : {}),
                ...(call.arguments.preferredEndTime !== undefined ? { preferredEndTime: call.arguments.preferredEndTime } : {}),
                ...(call.arguments.preferredWindow ? { preferredWindow: call.arguments.preferredWindow } : {}),
                ...(call.arguments.optionCount ? { optionCount: call.arguments.optionCount } : {}),
                ...(call.arguments.contextRef ? { contextRef: call.arguments.contextRef } : {}),
            };
        case "calendar.confirm_schedule":
            return {
                type: "confirm_schedule",
                confirmed: call.arguments.confirmed,
                ...(call.arguments.optionNumber ? { optionNumber: call.arguments.optionNumber } : {}),
                ...(call.arguments.itemChanges ? { itemChanges: call.arguments.itemChanges } : {}),
            };
        case "assistant.remember_todo":
            return {
                type: "remember_todo",
                ...call.arguments,
                title: call.arguments.title,
                autoSchedule: call.arguments.autoSchedule !== false,
                ...(call.arguments.date ? { date: call.arguments.date } : {}),
                ...(call.arguments.preferredWindow ? { preferredWindow: call.arguments.preferredWindow } : {}),
                ...(call.arguments.startTime ? { startTime: call.arguments.startTime } : {}),
                ...(call.arguments.recurrence ? { recurrence: call.arguments.recurrence } : {}),
                ...(call.arguments.reminderAtStart === true ? { reminderAtStart: true } : {}),
            };
        case "assistant.manage_todos":
            if (call.arguments.operation === "list" || call.arguments.operation === "list_shelved") {
                return {
                    type: "manage_todos",
                    operation: call.arguments.operation,
                    ...(call.arguments.limit ? { limit: call.arguments.limit } : {}),
                };
            }
            if (call.arguments.operation === "update") {
                return {
                    type: "manage_todos",
                    operation: "update",
                    target: call.arguments.target,
                    patch: call.arguments.patch,
                };
            }
            return {
                type: "manage_todos",
                operation: call.arguments.operation,
                target: call.arguments.target,
            };
        case "calendar.delete_event":
            return { type: "request_delete_event", target: toEventReference(call.arguments.target), ...(typeof call.arguments.confirmed === "boolean" ? { confirmed: call.arguments.confirmed } : {}) };
        case "calendar.delete_events":
            return { type: "request_delete_events", query: call.arguments.query };
        case "calendar.confirm_delete":
            return { type: "confirm_delete", confirmed: call.arguments.confirmed, ...(call.arguments.itemNumbers ? { itemNumbers: call.arguments.itemNumbers } : {}) };
        case "calendar.confirm_create":
            return { type: "confirm_create", confirmed: call.arguments.confirmed };
        case "calendar.daily_briefing":
            return { type: "daily_briefing", briefingType: call.arguments.briefingType, ...(call.arguments.date ? { date: call.arguments.date } : {}) };
        case "assistant.scope_decline":
            return { type: "scope_decline" };
        case "assistant.settings_summary":
            return { type: "settings_summary", ...(call.arguments.topic ? { topic: call.arguments.topic } : {}) };
        case "assistant.status_overview":
            return { type: "status_overview" };
        case "assistant.dismiss_context":
            return { type: "dismiss_context" };
        case "assistant.clarify":
            return {
                type: "clarify",
                question: call.arguments.question,
                missing: call.arguments.missing,
                ...(call.arguments.responseMode ? { responseMode: call.arguments.responseMode } : {}),
                ...(call.arguments.createDraft ? { createDraft: call.arguments.createDraft } : {}),
                ...(call.arguments.resolution ? { resolution: call.arguments.resolution } : {}),
            };
    }
}
function toEventReference(target) {
    if (target.kind === "last_event")
        return { kind: "last_event", eventId: "" };
    if (target.kind === "briefing_item")
        return { kind: "briefing_item", itemNumber: target.itemNumber };
    if (target.kind === "recent_event_item")
        return { kind: "recent_event_item", itemNumber: target.itemNumber };
    return target;
}
