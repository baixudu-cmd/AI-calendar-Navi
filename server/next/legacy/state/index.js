import { validDurationHold } from '../agent-api/duration-continuation.js';
import { reconcilePendingContext } from './pending-context.js';
import { normalizeTimeBounds } from '../scheduler/time-bounds.js';
import { normalizeExcludedWindowFields } from '../scheduler/excluded-windows.js';
import { normalizePendingMemory, normalizeMemoryList } from '../confirmed-memory/contracts.js';
import { normalizeActiveTodo } from './active-todo.js';
// 短期状态模块，只保存白名单上下文，避免发展成长期记忆。
import { normalizePendingResolution } from "./business-resolution.js";
import { validClarifyDuration, validUnqualifiedStartTime, validClarifyWindow } from "../contract/clarify-draft.js";
import { normalizeRangePlan } from "./range-plan.js";
import { normalizeConversation } from "./conversation.js";
import { normalizeTodoNotes } from '../contract/todo-notes.js';
import { normalizeTurnReceipts } from './turn-receipts.js';
// 创建内存状态容器；只接受白名单字段。
export function createShortTermStateStore(initial = {}) {
    let state = sanitizeState(initial);
    return {
        snapshot() {
            return structuredClone(state);
        },
        update(next) {
            state = sanitizeState({ ...state, ...next });
        },
        clearPendingClarification() {
            const { pending_clarification: _pending, ...rest } = state;
            state = rest;
        },
        clearPendingDelete() {
            const { pending_delete: _pending, ...rest } = state;
            state = rest;
        },
        clearPendingConflict() {
            const { pending_conflict: _pending, ...rest } = state;
            state = rest;
        },
        clearPendingSchedule() {
            const { pending_schedule: _pending, ...rest } = state;
            state = rest;
        },
        clearPendingImageDraft() {
            const { pending_image_draft: _pending, ...rest } = state;
            state = rest;
        },
    };
}
function sanitizeState(value) {
    const next = {};
    const memoryItems = normalizeMemoryList(value.memory_items);
    if (memoryItems.length)
        next.memory_items = memoryItems;
    const memory = normalizePendingMemory(value.pending_memory);
    if (memory)
        next.pending_memory = memory;
    const durationHold = validDurationHold(value.pending_duration_selection);
    if (durationHold) next.pending_duration_selection = durationHold;
    const resolution = normalizePendingResolution(value.pending_resolution);
    if (resolution)
        next.pending_resolution = resolution;
    const plan = normalizeRangePlan(value.pending_plan);
    if (plan)
        next.pending_plan = retainCleanupWindow(plan,value.pending_plan);
    const conversation = normalizeConversation(value.conversation_context);
    if (conversation)
        next.conversation_context = conversation;
    const receipts = normalizeTurnReceipts(value.turn_receipts);
    if (receipts.receipts.length)
        next.turn_receipts = receipts.receipts;
    if (receipts.partial)
        next.conversation_context = { ...(next.conversation_context || { version: 1, turns: [], pending: [] }), partial: true };
    const lastEvent = normalizeLastEvent(value.last_event);
    const activeTodo = normalizeActiveTodo(value.active_todo);
    if (activeTodo)
        next.active_todo = activeTodo;
    if (lastEvent)
        next.last_event = lastEvent;
    const pendingClarification = normalizePendingClarification(value.pending_clarification);
    if (pendingClarification)
        next.pending_clarification = pendingClarification;
    if (Array.isArray(value.briefing_items)) {
        const items = value.briefing_items.map(normalizeBriefingItem).filter((item) => Boolean(item));
        if (items.length > 0)
            next.briefing_items = items;
    }
    if (Array.isArray(value.recent_event_items)) {
        const items = value.recent_event_items.map(normalizeBriefingItem).filter((item) => Boolean(item));
        if (items.length > 0)
            next.recent_event_items = items;
    }
    const pendingDelete = normalizePendingDelete(value.pending_delete);
    if (pendingDelete)
        next.pending_delete = pendingDelete;
    const pendingConflict = normalizePendingConflict(value.pending_conflict);
    if (pendingConflict)
        next.pending_conflict = retainCleanupWindow(pendingConflict,value.pending_conflict);
    const pendingSchedule = normalizePendingSchedule(value.pending_schedule);
    if (pendingSchedule)
        next.pending_schedule = retainCleanupWindow(pendingSchedule,value.pending_schedule);
    const pendingImageDraft = normalizeRequiredEventDraft(value.pending_image_draft);
    if (pendingImageDraft)
        next.pending_image_draft = pendingImageDraft;
    if (Array.isArray(value.seed_items)) {
        const seedItems = value.seed_items.map(normalizeSeedItem).filter((item) => Boolean(item));
        if (seedItems.length > 0)
            next.seed_items = seedItems;
    }
    if (Array.isArray(value.pending_reminder_seed_items)) {
        const seedItems = value.pending_reminder_seed_items.map(normalizeSeedItem).filter((item) => Boolean(item));
        if (seedItems.length > 0)
            next.pending_reminder_seed_items = seedItems;
    }
    if (Array.isArray(value.pending_schedule_seed_items)) {
        const seedItems = value.pending_schedule_seed_items.map(normalizeSeedItem).filter((item) => Boolean(item));
        if (seedItems.length > 0)
            next.pending_schedule_seed_items = seedItems;
    }
    if (Array.isArray(value.pending_todo_seed_items)) {
        const seedItems = value.pending_todo_seed_items.map(normalizeSeedItem).filter((item) => Boolean(item));
        if (seedItems.length > 0)
            next.pending_todo_seed_items = seedItems;
    }
    if (Array.isArray(value.shelved_seed_items)) {
        const shelvedSeedItems = value.shelved_seed_items.map(normalizeSeedItem).filter((item) => Boolean(item));
        if (shelvedSeedItems.length > 0)
            next.shelved_seed_items = shelvedSeedItems;
    }
    return reconcilePendingContext(next);
}
// 确认预览在它自己的期限内保留原清理窗口，不受会话历史轮数或时限影响。
function retainCleanupWindow(preview, original) {
    const window=original?.cleanupWindow;
    if (!isRecord(window) || !isValidDate(window.date) || !isNonEmptyString(window.id) || window.id.length>200 ||
        !Number.isSafeInteger(window.start) || !Number.isSafeInteger(window.end) ||
        window.start<0 || window.end>1440 || window.start>=window.end) return preview;
    return {...preview,cleanupWindow:{id:window.id,date:window.date,start:window.start,end:window.end}};
}
function normalizeLastEvent(value) {
    if (!isRecord(value) || !isNonEmptyString(value.eventId) || !isNonEmptyString(value.title))
        return null;
    return {
        eventId: value.eventId,
        ...(value.recurringSeries === true ? { recurringSeries: true } : {}),
        title: value.title,
        ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
        ...(isNonEmptyString(value.startTime) ? { startTime: value.startTime } : {}),
    };
}
function isPendingClarification(value) {
    if (!isRecord(value) || !isNonEmptyString(value.question) || !Array.isArray(value.missing))
        return false;
    if (!value.missing.every(isNonEmptyString))
        return false;
    return true;
}
function normalizePendingClarification(value) {
    if (!isPendingClarification(value))
        return null;
    const createDraft = normalizeCreateDraft(value.createDraft, value.missing);
    return {
        question: value.question,
        ...(["ask", "hold", "review"].includes(String(value.responseMode)) ? { responseMode: value.responseMode } : {}),
        missing: value.missing,
        ...(createDraft ? { createDraft } : {}),
    };
}
function normalizeBriefingItem(value) {
    if (!isRecord(value) ||
        !Number.isInteger(value.itemNumber) ||
        Number(value.itemNumber) <= 0 ||
        !isNonEmptyString(value.eventId) ||
        !isNonEmptyString(value.title)) {
        return null;
    }
    return {
        itemNumber: Number(value.itemNumber),
        eventId: value.eventId,
        title: String(value.title),
        ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
        ...(isNonEmptyString(value.startTime) ? { startTime: value.startTime } : {}),
    };
}
function normalizePendingDelete(value) {
    if (!isRecord(value) || !isNonEmptyString(value.title))
        return null;
    if (value.source === "date_query" || value.source === "event_query") {
        if (Array.isArray(value.eventIds))
            return normalizePendingBatchDelete(value);
    }
    if (!isNonEmptyString(value.eventId))
        return null;
    if (value.source !== "last_event" && value.source !== "briefing_item" && value.source !== "recent_event_item" && value.source !== "event_query") {
        return null;
    }
    return {
        ...pendingDeleteDisplayFields(value),
        eventId: value.eventId,
        ...(value.recurringSeries === true ? { recurringSeries: true } : {}),
        title: value.title,
        source: value.source,
        ...((value.source === "briefing_item" || value.source === "recent_event_item") &&
            Number.isInteger(value.itemNumber) &&
            Number(value.itemNumber) > 0
            ? { itemNumber: Number(value.itemNumber) }
            : {}),
        ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
        ...(isNonEmptyString(value.startTime) ? { startTime: value.startTime } : {}),
    };
}
function normalizePendingBatchDelete(value) {
    if (!Array.isArray(value.eventIds))
        return null;
    const source = value.source === "event_query" ? "event_query" : "date_query";
    const eventIds = uniqueNonEmptyStrings(value.eventIds);
    if (eventIds.length === 0)
        return null;
    const items = Array.isArray(value.items)
        ? value.items.map(normalizePendingDeleteItem).filter((item) => Boolean(item))
        : [];
    const safeItems = items.filter((item) => eventIds.includes(item.eventId));
    return {
        source,
        title: String(value.title),
        eventIds,
        items: safeItems.length > 0 ? safeItems : eventIds.map((eventId) => ({ eventId, title: eventId })),
        ...(value.requireSelection === true ? { requireSelection: true } : {}),
        ...(isNonEmptyString(value.date) && isValidDate(value.date) ? { date: value.date } : {}),
        ...(isRecord(value.range) && isValidDateRange(value.range)
            ? { range: { startDate: value.range.startDate, endDate: value.range.endDate } }
            : {}),
    };
}
function normalizePendingDeleteItem(value) {
    if (!isRecord(value) || !isNonEmptyString(value.eventId) || !isNonEmptyString(value.title))
        return null;
    return {
        ...pendingDeleteDisplayFields(value),
        eventId: value.eventId,
        title: value.title,
        ...(isNonEmptyString(value.date) && isValidDate(value.date) ? { date: value.date } : {}),
        ...(isNonEmptyString(value.startTime) ? { startTime: value.startTime } : {}),
    };
}
function normalizeCreateDraft(value, missing = []) {
    if (!isRecord(value))
        return null;
    if (value.preferredWindow !== undefined && !validClarifyWindow(value.preferredWindow))
        return null;
    if (value.durationMinutes !== undefined && !validClarifyDuration(value.durationMinutes))
        return null;
    if (value.endDate !== undefined && (!isNonEmptyString(value.endDate) || !isValidDate(value.endDate)))
        return null;
    if (value.unqualifiedStartTime !== undefined && (!missing.includes('timePeriod') || !validUnqualifiedStartTime(value.unqualifiedStartTime) || value.startTime !== undefined || !isNonEmptyString(value.startTimeEvidence) || value.startTimeEvidence.length > 300))
        return null;
    const draft = {
        ...(validClarifyWindow(value.preferredWindow) ? { preferredWindow: value.preferredWindow } : {}),
        ...(validUnqualifiedStartTime(value.unqualifiedStartTime) ? { unqualifiedStartTime: value.unqualifiedStartTime } : {}),
        ...(isNonEmptyString(value.startTimeEvidence) && value.startTimeEvidence.length <= 300 ? { startTimeEvidence: value.startTimeEvidence } : {}),
        ...(validClarifyDuration(value.durationMinutes) ? { durationMinutes: value.durationMinutes } : {}),
        ...(isNonEmptyString(value.title) ? { title: value.title } : {}),
        ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
        ...(isNonEmptyString(value.startTime) ? { startTime: value.startTime } : {}),
        ...(isNonEmptyString(value.endTime) ? { endTime: value.endTime } : {}),
        ...(isNonEmptyString(value.endDate) ? { endDate: value.endDate } : {}),
        ...(isNonEmptyString(value.location) ? { location: value.location } : {}),
        ...((typeof value.reminderMinutes === "number" || isNumberArray(value.reminderMinutes)) ? { reminderMinutes: value.reminderMinutes } : {}),
        ...(value.reminderAtStart === true ? { reminderAtStart: true } : {}),
        ...(typeof value.notes === "string" ? { notes: value.notes } : {}),
    };
    return Object.keys(draft).length > 0 ? draft : null;
}
function normalizePendingConflict(value) {
    if (!isRecord(value) || !Array.isArray(value.conflicts))
        return null;
    const action = normalizePendingConflictAction(value.action);
    if (!action)
        return null;
    const conflicts = value.conflicts.map(normalizePendingConflictItem).filter((item) => Boolean(item));
    if (conflicts.length === 0)
        return null;
    return { action, conflicts, ...(typeof value.combinationChildMessageId === 'string' && /^update-create:[a-f0-9-]{36}:[0-9]$/.test(value.combinationChildMessageId) ? { combinationChildMessageId: value.combinationChildMessageId } : {}), ...(isNonEmptyString(value.continuationId) && /^ctx:[A-Za-z0-9_.:-]{1,200}$/.test(value.continuationId) ? { continuationId: value.continuationId } : {}) };
}
function normalizePendingSchedule(value) {
    if (!isRecord(value) || !isNonEmptyString(value.date) || !isValidDate(value.date) || !Array.isArray(value.options))
        return null;
    const options = value.options.map(normalizePendingScheduleOption).filter((option) => Boolean(option));
    if (options.length === 0)
        return null;
    return { date: value.date, options };
}
function normalizePendingScheduleOption(value) {
    if (!isRecord(value) || !Number.isInteger(value.optionNumber) || Number(value.optionNumber) <= 0 || !Array.isArray(value.items))
        return null;
    const items = value.items.map(normalizePendingScheduleItem).filter((item) => Boolean(item));
    if (items.length === 0 || items.length !== value.items.length)
        return null;
    return { optionNumber: Number(value.optionNumber), items };
}
function normalizePendingScheduleItem(value) {
    if (isRecord(value) && value.endDate !== undefined && (!isNonEmptyString(value.endDate) || !isValidDate(value.endDate)))
        return null;
    if (!isRecord(value) ||
        !Number.isInteger(value.itemNumber) ||
        Number(value.itemNumber) <= 0 ||
        !isNonEmptyString(value.title) ||
        !isNonEmptyString(value.date) ||
        !isValidDate(value.date) ||
        !isNonEmptyString(value.startTime) ||
        !Number.isInteger(value.durationMinutes) ||
        Number(value.durationMinutes) <= 0) {
        return null;
    }
    const excluded = normalizeExcludedWindowFields(value), bounds = normalizeTimeBounds(value);
    if (!excluded || !bounds)
        return null;
    const confidence = normalizeConfidence(value.confidence);
    const item = {
        ...excluded,
        ...(bounds.preferredStartTime ? { preferredStartTime: bounds.preferredStartTime } : {}),
        ...(bounds.preferredEndTime ? { preferredEndTime: bounds.preferredEndTime } : {}),
        itemNumber: Number(value.itemNumber),
        title: value.title,
        ...(Array.isArray(value.sourceIds) ? { sourceIds: uniqueNonEmptyStrings(value.sourceIds) } : {}),
        ...(Array.isArray(value.reasonCodes) ? { reasonCodes: uniqueNonEmptyStrings(value.reasonCodes) } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        date: value.date,
        startTime: value.startTime,
        durationMinutes: Number(value.durationMinutes),
        ...(isNonEmptyString(value.endTime) ? { endTime: value.endTime } : {}),
        ...(isNonEmptyString(value.endDate) ? { endDate: value.endDate } : {}),
        ...(isNonEmptyString(value.location) ? { location: value.location } : {}),
        ...(typeof value.reminderMinutes === "number" || Array.isArray(value.reminderMinutes)
            ? { reminderMinutes: value.reminderMinutes }
            : {}),
        ...(typeof value.notes === "string" ? { notes: value.notes } : {}),
    };
    return item;
}
function normalizeConfidence(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
        return undefined;
    return value;
}
function normalizePendingConflictAction(value) {
    if (!isRecord(value))
        return null;
    if (value.type === "create_event") {
        const event = normalizeRequiredEventDraft(value.event);
        return event ? { type: "create_event", event } : null;
    }
    if (value.type === "create_recurring_event") {
        const event = normalizeRequiredRecurringEventDraft(value.event);
        return event ? { type: "create_recurring_event", event } : null;
    }
    if (value.type === "create_events" && Array.isArray(value.events)) {
        const events = value.events.map(normalizeRequiredEventDraft);
        if (events.length === 0 || events.some((event) => !event))
            return null;
        return { type: "create_events", events: events };
    }
    return null;
}
function normalizeRequiredEventDraft(value) {
    if (!isRecord(value) || !isNonEmptyString(value.title) || !isNonEmptyString(value.date) || !isNonEmptyString(value.startTime)) {
        return null;
    }
    if (value.endDate !== undefined && (!isNonEmptyString(value.endDate) || !isValidDate(value.endDate)))
        return null;
    const sourceIds = Array.isArray(value.sourceIds) ? uniqueNonEmptyStrings(value.sourceIds) : [];
    return {
        title: value.title,
        date: value.date,
        startTime: value.startTime,
        ...(sourceIds.length > 0 ? { sourceIds } : {}),
        ...(value.reminderAtStart === true ? { reminderAtStart: true } : {}),
        ...(isNonEmptyString(value.endTime) ? { endTime: value.endTime } : {}),
        ...(isNonEmptyString(value.endDate) ? { endDate: value.endDate } : {}),
        ...(isNonEmptyString(value.location) ? { location: value.location } : {}),
        ...(typeof value.reminderMinutes === "number" || isNumberArray(value.reminderMinutes)
            ? { reminderMinutes: value.reminderMinutes }
            : {}),
        ...(typeof value.notes === "string" ? { notes: value.notes } : {}),
    };
}
function normalizeRequiredRecurringEventDraft(value) {
    if (!isRecord(value))
        return null;
    const event = normalizeRequiredEventDraft(value);
    if (!event || !isRecord(value.recurrence))
        return null;
    const recurrence = normalizeRecurrenceRule(value.recurrence);
    return recurrence ? { ...event, recurrence } : null;
}
function normalizeRecurrenceRule(value) {
    if ("rrule" in value)
        return null;
    if (value.interval !== undefined && (!Number.isInteger(value.interval) || Number(value.interval) <= 0))
        return null;
    if (value.count !== undefined && (!Number.isInteger(value.count) || Number(value.count) <= 0))
        return null;
    const common = {
        ...(Number.isInteger(value.interval) ? { interval: Number(value.interval) } : {}),
        ...(Number.isInteger(value.count) ? { count: Number(value.count) } : {}),
    };
    if (value.frequency === "daily") {
        if ("byWeekday" in value)
            return null;
        return { frequency: "daily", ...common };
    }
    if (value.frequency === "weekly") {
        if (!Array.isArray(value.byWeekday) || value.byWeekday.length === 0)
            return null;
        if (!value.byWeekday.every(isRecurrenceWeekday))
            return null;
        return { frequency: "weekly", ...common, byWeekday: [...new Set(value.byWeekday)] };
    }
    return null;
}
function isRecurrenceWeekday(value) {
    return value === "MO" || value === "TU" || value === "WE" || value === "TH" || value === "FR" || value === "SA" || value === "SU";
}
function normalizePendingConflictItem(value) {
    if (!isRecord(value) || !isNonEmptyString(value.title) || !isNonEmptyString(value.start))
        return null;
    return {
        ...(isNonEmptyString(value.existingEventId) ? { existingEventId: value.existingEventId } : {}),
        title: value.title,
        start: value.start,
    };
}
function normalizeSeedItem(value) {
    if (!isRecord(value) || !isNonEmptyString(value.seedId) || !isNonEmptyString(value.title))
        return null;
    const notes = normalizeTodoNotes(value);
    if (!notes)
        return null;
    return {
        ...(notes.notes ? { notes: notes.notes } : {}),
        seedId: value.seedId,
        title: value.title,
        ...(isNonEmptyString(value.targetDate) && isValidDate(value.targetDate) ? { targetDate: value.targetDate } : {}),
        ...(isNonEmptyString(value.startTime) && isValidTime(value.startTime) ? { startTime: value.startTime } : {}),
        ...(isRecord(value.recurrence) && normalizeRecurrenceRule(value.recurrence) ? { recurrence: normalizeRecurrenceRule(value.recurrence) } : {}),
        ...(isNonEmptyString(value.reminderAt) ? { reminderAt: value.reminderAt } : {}),
        ...(value.reminderAtStart === true ? { reminderAtStart: true } : {}),
        ...(value.status === "shelved" ? { status: "shelved" } : {}),
        ...(Number.isInteger(value.pullbackCount) && Number(value.pullbackCount) >= 0 ? { pullbackCount: Number(value.pullbackCount) } : {}),
        ...(isNonEmptyString(value.lastPullbackAt) && isValidDate(value.lastPullbackAt) ? { lastPullbackAt: value.lastPullbackAt } : {}),
        ...(isNonEmptyString(value.createdAt) ? { createdAt: value.createdAt } : {}),
        ...(isNonEmptyString(value.sourceText) ? { sourceText: value.sourceText } : {}),
        ...(Number.isSafeInteger(value.durationMinutes) && Number(value.durationMinutes) >= 1 && Number(value.durationMinutes) <= 10080 ? { durationMinutes: Number(value.durationMinutes) } : {}),
        ...(typeof value.durationEstimated === 'boolean' ? { durationEstimated: value.durationEstimated } : {}),
        ...([1, 2, 3].includes(Number(value.priority)) && typeof value.priority === 'number' ? { priority: value.priority } : {}),
        ...(isNonEmptyString(value.deadline) && isValidDate(value.deadline) ? { deadline: value.deadline } : {}),
        ...(['morning', 'afternoon', 'evening'].includes(String(value.preferredWindow)) ? { preferredWindow: value.preferredWindow } : {}),
        ...(typeof value.splitAllowed === 'boolean' ? { splitAllowed: value.splitAllowed } : {}),
        ...(Number.isSafeInteger(value.minBlockMinutes) && Number(value.minBlockMinutes) > 0 && Number.isSafeInteger(value.durationMinutes) && Number(value.durationMinutes) >= 1 && Number(value.durationMinutes) <= 10080 && Number(value.minBlockMinutes) <= Number(value.durationMinutes) ? { minBlockMinutes: Number(value.minBlockMinutes) } : {}),
    };
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isNumberArray(value) {
    return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "number" && Number.isFinite(item));
}
function uniqueNonEmptyStrings(values) {
    const result = [];
    for (const value of values) {
        if (!isNonEmptyString(value))
            continue;
        const trimmed = value.trim();
        if (!result.includes(trimmed))
            result.push(trimmed);
    }
    return result;
}
function isValidDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
        return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
function isValidTime(value) {
    const [hourText, minuteText, secondText] = value.split(":");
    if (!hourText || !minuteText || hourText.length !== 2 || minuteText.length !== 2)
        return false;
    if (secondText !== undefined && secondText.length !== 2)
        return false;
    const hour = Number(hourText);
    const minute = Number(minuteText);
    const second = secondText === undefined ? 0 : Number(secondText);
    return Number.isInteger(hour) && Number.isInteger(minute) && Number.isInteger(second) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}
function isValidDateRange(value) {
    return isNonEmptyString(value.startDate) && isNonEmptyString(value.endDate) && isValidDate(value.startDate) && isValidDate(value.endDate);
}
// 待删展示只保留实际读取的地点与完整结束字段，不根据开始时间补造结束。
function pendingDeleteDisplayFields(value) {
    const result = {};
    if (typeof value.location === 'string' && value.location.length <= 2000)
        result.location = value.location;
    if (typeof value.endDate === 'string' && isValidDate(value.endDate) && typeof value.endTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.endTime)) {
        result.endDate = value.endDate;
        result.endTime = value.endTime;
    }
    return result;
}
