import { normalizeTimeBounds } from '../scheduler/time-bounds.js';
import { normalizeExcludedWindowFields } from '../scheduler/excluded-windows.js';
import { confirmSchedule, formatScheduleProposalReply, proposeSchedule, selectScheduleItemsFromMemoryDream, selectSchedulePreferencesFromMemoryDream, } from "../scheduler/index.js";
import { inheritScheduleConstraints, scheduleConstraintDate, filterConstrainedOptions, scheduleDurationNotice } from './todo-schedule-constraints.js';
import { needsRangePreview, previewScheduleAlternatives } from './schedule-alternatives.js';
import { hasCompleteCalendarList } from '../calendar/read-completeness.js';
import { localPlanningTime } from './range-planning.js';
import { canAcceptScheduleChoice, canCancelScheduleChoice, resolveScheduleOption, supportsScheduleTimeChange } from './schedule-choice.js';
export async function executeScheduleProposal(input) {
    const pendingSchedule = input.state.snapshot().pending_schedule;
    const fallbackItems = input.fallbackItems || [];
    const explicitItems = normalizeExecutableScheduleItems(input.action.items);
    if (!explicitItems.ok)
        return { ok: false, reply: `没有成功：${explicitItems.message}`, actionType: "propose_schedule" };
    const currentItemStarts = explicitItems.items.map(item => item.preferredStartTime !== undefined);
    if (input.action.contextRef === 'pending_schedule')
        explicitItems.items = inheritPendingExclusions(explicitItems.items, pendingSchedule);
    const activeSeedIds = currentActiveSeedIds(input.fallbackItems, input.state);
    const memoryDream = await loadScheduleMemory(input.memoryDreamStore, activeSeedIds);
    const candidateItems = memoryDream.items || [];
    const pendingItems = input.action.contextRef === "pending_schedule" ? scheduleItemsFromPendingSchedule(pendingSchedule) : [];
    const selectedItems = explicitItems.items.length > 0 ? explicitItems.items : pendingItems.length > 0 ? pendingItems : candidateItems.length > 0 ? candidateItems : fallbackItems;
    const inherited = inheritScheduleConstraints(selectedItems, input.state.snapshot().seed_items || [], explicitItems.items.length ? 'explicit' : pendingItems.length ? 'pending' : 'fallback');
    if (!inherited.ok)
        return unavailable(inherited.message);
    // 本轮明确的新粗时段替换继承的旧钟点提示；当前逐项明确钟点及结束上限继续保留。
    const rawItems = inherited.items.map((item, index) => ({ ...item, ...(input.action.preferredWindow && !input.action.preferredStartTime && !currentItemStarts[index] ? { preferredStartTime: undefined } : {}), ...(input.action.preferredStartTime ? { preferredStartTime: input.action.preferredStartTime } : {}), ...(input.action.preferredEndTime !== undefined ? { preferredEndTime: input.action.preferredEndTime } : {}) }));
    if (rawItems.some(item => !normalizeTimeBounds(item, true)))
        return unavailable('可安排时间窗口无效。');
    if (rawItems.length === 0)
        return { ok: false, reply: "没有成功：没有可安排的待办候选。", actionType: "propose_schedule" };
    const userControlledDate = input.action.date || (input.action.contextRef === 'pending_schedule' ? pendingSchedule?.date : undefined);
    const preview = () => previewScheduleAlternatives({ items: rawItems, action: { ...input.action, ...(userControlledDate ? { date: userControlledDate } : {}) }, calendar: input.calendar, state: input.state, defaultDate: input.defaultDate, now: input.now, timezone: input.timezone });
    if (needsRangePreview(rawItems, input.action))
        return preview();
    const constraints = scheduleConstraintDate(rawItems, { date: userControlledDate, preferredWindow: input.action.preferredWindow, preferredStartTime: input.action.preferredStartTime, defaultDate: input.defaultDate });
    if (!constraints.ok)
        return preview();
    const { date } = constraints, items = rawItems.map(item => ({ ...item, date, }));
    const current = localPlanningTime(input.now, input.timezone);
    if (date < current.date)
        return unavailable("这天已经过去了，你想改到哪天？");
    if (pendingSchedule && shouldReuseStablePendingSchedule(input.action, explicitItems.items)) {
        const checked = filterConstrainedOptions(pendingSchedule, items, constraints.window);
        if (checked.options.length && checked.options.every(option => option.items.every(item => !slotElapsed(item, current)))) {
            for (const option of checked.options)
                for (const [index, item] of option.items.entries())
                    item.reasonCodes = items[index].reasonCodes;
            input.state.update({ pending_schedule: checked });
            return { ok: true, reply: proposalReply(checked), actionType: 'propose_schedule' };
        }
    }
    let readSucceeded = false;
    const proposal = await proposeSchedule({
        calendar: { ...input.calendar, listEvents: async (query) => { const result = await input.calendar.listEvents(query); readSucceeded = hasCompleteCalendarList(result); return result; } },
        date,
        notBefore: date === current.date ? current.startTime : undefined,
        items,
        optionCount: input.action.optionCount,
        preferences: mergeSchedulePreferences({
            preferences: memoryDream.preferences,
            preferredStartTime: input.action.preferredStartTime,
            preferredWindow: constraints.window,
            defaultStartTime: input.defaultStartTime,
            pendingSchedule,
        }),
    });
    if (!proposal.ok)
        return readSucceeded ? preview() : unavailable(proposal.message);
    const checked = filterConstrainedOptions(proposal.pendingSchedule, items, constraints.window);
    if (input.action.preferredStartTime)
        checked.options = checked.options.filter(option => option.items.every(item => item.startTime >= input.action.preferredStartTime)).map((option, index) => ({ ...option, optionNumber: index + 1 }));
    if (!checked.options.length)
        return preview();
    input.state.update({ pending_schedule: checked });
    return { ok: true, reply: proposalReply(checked), actionType: "propose_schedule" };
}
function shouldReuseStablePendingSchedule(action, explicitItems) {
    return Boolean(action.contextRef === "pending_schedule" &&
        explicitItems.length === 0 &&
        !action.date &&
        !action.preferredStartTime &&
        action.preferredEndTime === undefined &&
        !action.preferredWindow &&
        !action.optionCount);
}
function scheduleItemsFromPendingSchedule(pendingSchedule) {
    const firstOption = pendingSchedule?.options[0];
    if (!firstOption)
        return [];
    return firstOption.items.map((item) => ({
        title: item.title,
        ...normalizeExcludedWindowFields(item),
        ...(item.preferredStartTime ? { preferredStartTime: item.preferredStartTime } : {}),
        ...(item.preferredEndTime ? { preferredEndTime: item.preferredEndTime } : {}),
        ...(item.sourceIds && item.sourceIds.length > 0 ? { sourceIds: item.sourceIds } : {}),
        ...(item.reasonCodes && item.reasonCodes.length > 0 ? { reasonCodes: item.reasonCodes } : {}),
        ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
        ...(item.durationMinutes ? { durationMinutes: item.durationMinutes } : {}),
        ...(item.location ? { location: item.location } : {}),
        ...(item.reminderMinutes !== undefined ? { reminderMinutes: item.reminderMinutes } : {}),
        ...(item.notes !== undefined ? { notes: item.notes } : {}),
    }));
}
function normalizeExecutableScheduleItems(items) {
    const executableItems = [];
    for (const item of items) {
        if (!item.title?.trim()) {
            return { ok: false, message: "排程事项需要先解析成明确标题。" };
        }
        const excluded = normalizeExcludedWindowFields(item);
        if (!excluded)
            return { ok: false, message: "排程禁排时段或暂拟标记无效。" };
        executableItems.push({
            ...excluded,
            title: item.title.trim(),
            ...(item.preferredEndTime !== undefined ? { preferredEndTime: item.preferredEndTime } : {}),
            ...(item.preferredStartTime ? { preferredStartTime: item.preferredStartTime } : {}),
            ...(item.sourceIds ? { sourceIds: item.sourceIds } : {}),
            ...(item.durationMinutes ? { durationMinutes: item.durationMinutes } : {}),
            ...(typeof item.durationEstimated === 'boolean' ? { durationEstimated: item.durationEstimated } : {}),
            ...(item.reasonCodes ? { reasonCodes: item.reasonCodes } : {}),
            ...(item.location ? { location: item.location } : {}),
            ...(item.reminderMinutes !== undefined ? { reminderMinutes: item.reminderMinutes } : {}),
            ...(item.notes !== undefined ? { notes: item.notes } : {}),
        });
    }
    return { ok: true, items: executableItems };
}
export function resolveScheduleConfirmation(input) {
    const pendingSchedule = input.state.snapshot().pending_schedule;
    let optionNumber = input.action.optionNumber;
    if (!input.action.confirmed && pendingSchedule && !canCancelScheduleChoice(input.sourceText)) {
        return { ok: false, message: "选项我先留着，你选好再告诉我。" };
    }
    if (input.action.confirmed && pendingSchedule) {
        if (!canAcceptScheduleChoice(input.sourceText))
            return { ok: false, message: "你确定要按这份方案安排吗？" };
        if (pendingSchedule.options.length > 1) {
            optionNumber = resolveScheduleOption(input.sourceText, pendingSchedule);
            if (optionNumber === undefined)
                return { ok: false, message: "你想选哪个？告诉我编号或开始时间就行。" };
            if (input.action.optionNumber !== optionNumber && input.action.itemChanges?.length) {
                return { ok: false, message: "我没核对清楚你要改的是哪个方案，先告诉我选第几个吧。" };
            }
        }
        const changes = input.action.itemChanges || [];
        if (changes.length && !/改|调|换|挪|移|备注|地点|提醒|加上|改成/.test(input.sourceText)) {
            return { ok: false, message: "我还没核对清楚方案要改哪里，先保留原来的选项。" };
        }
        const option = pendingSchedule.options.find(candidate => candidate.optionNumber === (optionNumber ?? pendingSchedule.options[0]?.optionNumber));
        for (const change of changes) {
            const item = option?.items.find(candidate => candidate.itemNumber === (change.itemNumber ?? 1));
            if (change.date && item && change.date !== item.date)
                return { ok: false, message: "你要换到哪天？我可以先重新查空档。" };
            if (change.startTime && item && change.startTime !== item.startTime && !supportsScheduleTimeChange(change.startTime, input.sourceText)) {
                return { ok: false, message: "你想把它改到几点？我先保留原方案。" };
            }
        }
    }
    const confirmation = confirmSchedule({
        pendingSchedule,
        confirmed: input.action.confirmed,
        optionNumber,
        itemChanges: input.action.itemChanges,
    });
    if (confirmation.ok && "action" in confirmation) {
        const current = localPlanningTime(input.now, input.timezone);
        const drafts = confirmation.action.type === "create_event" ? [confirmation.action.event] : confirmation.action.events;
        if (drafts.some(draft => slotElapsed(draft, current)))
            return { ok: false, message: "这个时段已经过去了。你可以选其他时段，或者我再找找空档。" };
    }
    // 选错编号或日历尚未写入时保留候选；成功消费由执行入口处理。
    if (confirmation.ok && "canceled" in confirmation)
        input.state.clearPendingSchedule();
    return confirmation;
}
// 推荐与确认使用同一个业务时区，已经过去的时段不能再自动排入日历。
function slotElapsed(slot, current) {
    return slot.date < current.date || slot.date === current.date && slot.startTime < current.startTime;
}
function mergeSchedulePreferences(input) {
    const preferredWindows = input.preferredWindow ? [input.preferredWindow] : input.preferredStartTime ? [] : input.preferences?.preferredWindows || [];
    const defaultStartTime = input.preferredWindow ? undefined : input.defaultStartTime;
    return {
        preferredStartTimes: [input.preferredStartTime, ...(input.preferences?.preferredStartTimes || []), defaultStartTime].filter((time) => Boolean(time)),
        preferredWindows,
        ...(input.preferences?.preferredReminderMinutes && input.preferences.preferredReminderMinutes.length > 0
            ? { preferredReminderMinutes: input.preferences.preferredReminderMinutes }
            : {}),
    };
}
// 当前事项列表明确时，历史记忆必须仍指向活跃的真实 Seed。
function currentActiveSeedIds(fallbackItems, state) {
    if (fallbackItems !== undefined) {
        return new Set(fallbackItems.flatMap((item) => item.sourceIds || []).filter((id) => id.startsWith("seed_")));
    }
    const items = state.snapshot().seed_items;
    return items === undefined ? undefined : new Set(items.filter((item) => item.status !== "shelved").map((item) => item.seedId));
}
// 仅移除来源已经结束的排程候选，保留观察历史与用户偏好。
async function loadScheduleMemory(memoryDreamStore, activeSeedIds) {
    if (!memoryDreamStore)
        return { items: [], preferences: undefined };
    try {
        const entries = (await memoryDreamStore.load()).entries.filter((entry) => {
            if (activeSeedIds === undefined || entry.kind !== "schedule_candidate")
                return true;
            return entry.sourceIds.filter((id) => id.startsWith("seed_")).every((id) => activeSeedIds.has(id));
        });
        return {
            items: selectScheduleItemsFromMemoryDream(entries),
            preferences: selectSchedulePreferencesFromMemoryDream(entries),
        };
    }
    catch {
        return { items: [], preferences: undefined };
    }
}
// 推荐失败保留实际待办，避免用户把失败或未排期误认成已创建。
function unavailable(message) { return { ok: false, reply: message + ' 待办仍保留，尚未排期。', actionType: 'propose_schedule' }; }
// 估算说明来自持久化来源，不额外调用模型或反复追问已知用时。
function proposalReply(pending) { return [formatScheduleProposalReply(pending), scheduleDurationNotice(pending)].filter(Boolean).join('\n'); }
// 续改遗漏的禁排字段沿用当前方案；显式空数组解除，重新指定窗口清除旧暂拟来源。
function inheritPendingExclusions(items, pending) {
    const previous = pending?.options[0]?.items || [];
    return items.map((item, index) => {
        const old = previous.find(candidate => item.sourceIds?.some(id => candidate.sourceIds?.includes(id))) || previous.find(candidate => candidate.title === item.title) || (items.length === previous.length ? previous[index] : undefined);
        if (!old)
            return item;
        const merged = { ...item, ...normalizeTimeBounds(old), ...normalizeTimeBounds(item, true), ...normalizeExcludedWindowFields(old), ...normalizeExcludedWindowFields(item) };
        if (item.excludedWindows !== undefined && item.excludedWindowsEstimated === undefined)
            delete merged.excludedWindowsEstimated;
        return merged;
    });
}
