// 确定性日历 API：所有不需要模型判断的日历能力都集中在这里。
export function createEvent(adapter, event) {
    return adapter.createEvent(event);
}
export async function listEvents(adapter, input) {
    const result = await adapter.listEvents(input);
    if (!result.ok)
        return result;
    return { ...result, data: sortEventsByStart(result.data, input.date) };
}
export function updateEvent(adapter, input) {
    if (!input.eventId.trim())
        return Promise.resolve(guardRejected("修改日程需要明确的事件 ID。"));
    return adapter.updateEvent(input);
}
export function deleteEvent(adapter, input) {
    if (!input.eventId.trim())
        return Promise.resolve(guardRejected("删除日程需要明确的事件 ID。"));
    return adapter.deleteEvent(input);
}
export async function deleteManyEvents(adapter, input) {
    if (!input.confirmed)
        return { ok: false, code: "confirmation_required", message: "批量删除需要先确认。" };
    const eventIds = [...new Set(input.eventIds.map((eventId) => eventId.trim()).filter(Boolean))];
    if (eventIds.length === 0)
        return guardRejected("批量删除需要至少一个明确的事件 ID。");
    const deletedEventIds = [];
    for (const [index, eventId] of eventIds.entries()) {
        const result = await adapter.deleteEvent({ eventId });
        if (!result.ok) {
            // 保留已删除事实，交给上层清理提醒；不重试整个批次或自动恢复已删日程。
            return {
                ...result,
                partialDeletedEventIds: deletedEventIds,
                failedEventId: eventId,
                unexecutedEventIds: eventIds.slice(index + 1),
            };
        }
        deletedEventIds.push(result.data.eventId);
    }
    return { ok: true, data: { deletedEventIds } };
}
export function clearCalendar(_adapter, _input) {
    return Promise.resolve({ ok: false, code: "guard_rejected", message: "全删日历没有开放给助手运行时。" });
}
function guardRejected(message) {
    return { ok: false, code: "guard_rejected", message };
}
// 日历查询统一按开始时间升序返回，避免上游返回顺序影响用户看到的当天安排。
function sortEventsByStart(events, fallbackDate) {
    return events
        .map((event, index) => ({ event, index, sortValue: readEventSortValue(event, fallbackDate) }))
        .sort((left, right) => {
        if (left.sortValue !== right.sortValue)
            return left.sortValue - right.sortValue;
        return left.index - right.index;
    })
        .map((item) => item.event);
}
// 解析 adapter 返回的稳定开始时间；无法解析的事件保留在最后且保持原始相对顺序。
function readEventSortValue(event, fallbackDate) {
    const fullDateTime = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(event.start);
    if (fullDateTime)
        return Date.UTC(Number(fullDateTime[1]), Number(fullDateTime[2]) - 1, Number(fullDateTime[3]), Number(fullDateTime[4]), Number(fullDateTime[5]));
    const timeOnly = /^(\d{2}):(\d{2})$/.exec(event.start);
    const stableFallbackDate = fallbackDate ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(fallbackDate) : undefined;
    if (timeOnly && stableFallbackDate) {
        return Date.UTC(Number(stableFallbackDate[1]), Number(stableFallbackDate[2]) - 1, Number(stableFallbackDate[3]), Number(timeOnly[1]), Number(timeOnly[2]));
    }
    return Number.MAX_SAFE_INTEGER;
}
