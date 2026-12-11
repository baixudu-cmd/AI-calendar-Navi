import { normalizeBeforeEvent, normalizeBeforeEventBindings } from '../contract/before-event.js';
// 多日方案的持久化合同：只保存可审阅任务、时段、未排原因及确认进度，不接受外部执行凭据。
import { normalizeTimeBounds } from '../scheduler/time-bounds.js';
import { normalizeTodoNotes, TODO_NOTES_MAX_LENGTH } from '../contract/todo-notes.js';
import { normalizeExcludedWindows } from '../scheduler/excluded-windows.js';
import { CALENDAR_CAPABILITIES } from '../config/calendar-capabilities.js';
// 白名单恢复完整方案；不让磁盘扩展字段变成确认操作或工具参数。
export function normalizeRangePlan(value) {
    if (!record(value) || !text(value.id, 200) || !text(value.createdAt, 100) || !Number.isSafeInteger(value.expiresAt) || !['draft', 'executing', 'uncertain'].includes(String(value.status)) || !date(value.startDate) || !date(value.endDate) || value.endDate < value.startDate || Date.parse(value.endDate) - Date.parse(value.startDate) > 6 * 86400000)
        return;
    if (!Array.isArray(value.tasks) || !value.tasks.length || value.tasks.length > CALENDAR_CAPABILITIES.maxPlanTasks || !Array.isArray(value.items) || value.items.length > CALENDAR_CAPABILITIES.maxPlanParts || !Array.isArray(value.unscheduled) || !Array.isArray(value.assumptions) || !value.assumptions.every(s => text(s, 1000)))
        return;
    const tasks = [];
    const ids = new Set();
    for (const raw of value.tasks) {
        const task = normalizeRangeTask(raw);
        if (!task || ids.has(task.id))
            return;
        ids.add(task.id);
        tasks.push(task);
    }
    const items = [];
    for (const raw of value.items) {
        if (!record(raw) || !ids.has(raw.taskId) || !text(raw.title, 500) || !date(raw.date) || !clock(raw.startTime) || !clock(raw.endTime) || !positive(raw.durationMinutes) || !positive(raw.partNumber) || !positive(raw.partCount))
            return;
        items.push({ taskId: raw.taskId, title: raw.title, date: raw.date, startTime: raw.startTime, endTime: raw.endTime, durationMinutes: raw.durationMinutes, partNumber: raw.partNumber, partCount: raw.partCount, ...(raw.endDate && date(raw.endDate) ? { endDate: raw.endDate } : {}), ...metadata(raw) });
    }
    const unscheduled = [];
    for (const raw of value.unscheduled) {
        if (!record(raw) || !ids.has(raw.taskId) || !text(raw.title, 500) || !text(raw.reason, 1000))
            return;
        unscheduled.push({ taskId: raw.taskId, title: raw.title, reason: raw.reason });
    }
    const beforeEventBindings = value.beforeEventBindings === undefined ? undefined : normalizeBeforeEventBindings(value.beforeEventBindings, ids);
    if (value.beforeEventBindings !== undefined && !beforeEventBindings)
        return;
    const settings = normalizePlanSettings(value.settings);
    if (!settings || !Number.isSafeInteger(value.completedCount) || value.completedCount < 0 || value.completedCount > items.length)
        return;
    return { ...(beforeEventBindings ? { beforeEventBindings } : {}), id: value.id, createdAt: value.createdAt, expiresAt: value.expiresAt, status: value.status, startDate: value.startDate, endDate: value.endDate, tasks, items, unscheduled, assumptions: [...value.assumptions], settings, completedCount: value.completedCount };
}
// 模型可以补充已授权任务限制，编号和时长不能为空或重复。
export function normalizeRangeTask(raw) {
    if (!record(raw) || !text(raw.id, 200) || !text(raw.title, 500) || !positive(raw.durationMinutes) || raw.durationMinutes > 7 * 24 * 60)
        return;
    if (raw.priority !== undefined && ![1, 2, 3].includes(raw.priority) || raw.deadline !== undefined && !date(raw.deadline) || raw.preferredDate !== undefined && !date(raw.preferredDate) || raw.preferredWindow !== undefined && !['morning', 'afternoon', 'evening'].includes(raw.preferredWindow) || raw.splitAllowed !== undefined && typeof raw.splitAllowed !== 'boolean' || raw.minBlockMinutes !== undefined && !positive(raw.minBlockMinutes))
        return;
    if (raw.reminderMinutes !== undefined && !validLeads(raw.reminderMinutes) || raw.reminderAtStart !== undefined && typeof raw.reminderAtStart !== 'boolean')
        return;
    if (!normalizeTodoNotes(raw))
        return;
    const beforeEvent = raw.beforeEvent === undefined ? undefined : normalizeBeforeEvent(raw.beforeEvent);
    if (raw.beforeEvent !== undefined && !beforeEvent)
        return;
    const excludedWindows = raw.excludedWindows === undefined ? undefined : normalizeExcludedWindows(raw.excludedWindows);
    if (raw.excludedWindows !== undefined && !excludedWindows || raw.excludedWindowsEstimated !== undefined && typeof raw.excludedWindowsEstimated !== 'boolean')
        return;
    const bounds = normalizeTimeBounds(raw);
    if (!bounds)
        return;
    if (raw.startTime !== undefined && !clock(raw.startTime))
        return;
    if (raw.preferredStartTime !== undefined && !clock(raw.preferredStartTime))
        return;
    if (raw.sourceIds !== undefined && (!Array.isArray(raw.sourceIds) || raw.sourceIds.some(id => !text(id, 300))))
        return;
    return { ...(beforeEvent ? { beforeEvent } : {}), id: raw.id, title: raw.title, durationMinutes: raw.durationMinutes, ...(excludedWindows !== undefined ? { excludedWindows } : {}), ...(typeof raw.excludedWindowsEstimated === 'boolean' ? { excludedWindowsEstimated: raw.excludedWindowsEstimated } : {}), ...(raw.durationEstimated === true ? { durationEstimated: true } : {}), ...(raw.priority ? { priority: raw.priority } : {}), ...(raw.deadline ? { deadline: raw.deadline } : {}), ...(raw.preferredDate ? { preferredDate: raw.preferredDate } : {}), ...(raw.startTime ? { startTime: raw.startTime } : {}), ...(raw.preferredStartTime ? { preferredStartTime: raw.preferredStartTime } : {}), ...(typeof bounds.preferredEndTime === 'string' ? { preferredEndTime: bounds.preferredEndTime } : {}), ...(raw.preferredWindow ? { preferredWindow: raw.preferredWindow } : {}), ...(typeof raw.splitAllowed === 'boolean' ? { splitAllowed: raw.splitAllowed } : {}), ...(raw.minBlockMinutes ? { minBlockMinutes: raw.minBlockMinutes } : {}), ...metadata(raw) };
}
// 工作时段与缓冲必须通过明确的格式和范围检查，不能夹带其他设置。
export function normalizePlanSettings(raw) {
    if (raw === undefined)
        return {};
    if (!record(raw))
        return;
    if (raw.workStart !== undefined && !clock(raw.workStart) || raw.workEnd !== undefined && raw.workEnd !== '24:00' && !clock(raw.workEnd) || raw.bufferMinutes !== undefined && (!Number.isSafeInteger(raw.bufferMinutes) || raw.bufferMinutes < 0 || raw.bufferMinutes > 240) || raw.weekdays !== undefined && (!Array.isArray(raw.weekdays) || !raw.weekdays.length || raw.weekdays.some(n => !Number.isInteger(n) || n < 0 || n > 6)))
        return;
    return { ...(raw.workStart ? { workStart: raw.workStart } : {}), ...(raw.workEnd ? { workEnd: raw.workEnd } : {}), ...(raw.bufferMinutes !== undefined ? { bufferMinutes: raw.bufferMinutes } : {}), ...(raw.weekdays ? { weekdays: [...new Set(raw.weekdays)] } : {}) };
}
// 只复制任务的业务附属字段，不复制任意模型对象。
function metadata(raw) { return { ...(raw.reminderAtStart === true ? { reminderAtStart: true } : {}), ...(Array.isArray(raw.sourceIds) ? { sourceIds: raw.sourceIds.filter(id => text(id, 300)) } : {}), ...(text(raw.location, 2000) ? { location: raw.location } : {}), ...(typeof raw.notes === 'string' && raw.notes.length <= TODO_NOTES_MAX_LENGTH ? { notes: raw.notes } : {}), ...(validLeads(raw.reminderMinutes) ? { reminderMinutes: Array.isArray(raw.reminderMinutes) ? [...raw.reminderMinutes] : raw.reminderMinutes } : {}) }; }
// 数字提前量0表示关闭，数组最多保留三个明确的提醒点。
function validLeads(v) { const valid = (n) => Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= 1440; return valid(v) || Array.isArray(v) && v.length > 0 && v.length <= 3 && v.every(valid); }
// 基础字段校验不解析自然语言。
function record(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
// 有界文字用于存储和展示。
function text(v, max) { return typeof v === 'string' && v.trim().length > 0 && v.length <= max; }
// 日期必须经过真实日历校验，不能只匹配外形。
function date(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v; }
// 时刻限定为有效24小时分钟格式。
function clock(v) { return typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v); }
// 时长和分段编号使用正整数。
function positive(v) { return Number.isSafeInteger(v) && Number(v) > 0; }
