import { validAppendNotesPatch, resolveAppendedNotes, appendNotesHash, relativeAdjustmentHash } from '../contract/update-notes.js';
// 修改流程先读取原日程，再保留实际时长和跨日结束日期；写后核对只依据供应商返回的事实。
import { resolveContextEvent, contextCandidate, businessResolutionQuestion, type ContextEventCandidate, type BusinessResolution, type ExpectedRelativeUpdate } from "../state/business-resolution.js";
import { resolveBriefingItemUpdate } from "../briefing/index.js";
import { hasCompleteCalendarList } from "../calendar/read-completeness.js";
import { calendarEventInterval } from "../calendar/time-interval.js";
import { findEventsByStructuredQuery, parseEventStart } from "./event-query.js";
import type { CalendarAdapter } from "../calendar/action-executor.js";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import type { CalendarAction } from "../contract/index.js";
import type { ShortTermStateStore } from "../state/index.js";
type UpdateAction = Extract<CalendarAction, { type: "update_event" }>;
type UpdateEventPatch = UpdateAction["patch"];
type Resolved = { ok: true; action: CalendarAction; noOpEvent?:FeishuCalendarEvent; reminderTarget?:FeishuCalendarEvent; adjustmentCandidate?:ContextEventCandidate;expectedUpdate?:ExpectedRelativeUpdate } | { ok: false; message: string; resolution?:BusinessResolution;candidates?:ContextEventCandidate[] };

// 解析目标后只读取原日期，不能到新日期找不到事件便猜成一小时。
export async function resolveExecutableAction(action: CalendarAction, state: ShortTermStateStore, calendar: CalendarAdapter, now?: string, timezone?: string, trackUpdate = false, selectedUpdate?: ContextEventCandidate, readReminderTarget = false, durationSelected = false): Promise<Resolved> {
    if (action.type !== "update_event")
        return { ok: true, action };
    if (trackUpdate && state.snapshot().pending_resolution?.status === 'uncertain')
        return { ok: false, message: '上次修改的结果还需要核对，我保留了原记录，尚未提交新的修改。' };
    if (!validAppendNotesPatch(action.patch))
        return { ok: false, message: "追加备注需要明确文字，不能同时替换整段备注。" };
    if (action.target.kind === 'context_event') {
        const candidate = durationSelected && selectedUpdate?.ref === action.target.ref ? selectedUpdate : resolveContextEvent(state.snapshot(), action.target.ref, now);
        if (!candidate || selectedUpdate && candidate.ref !== selectedUpdate.ref)
            return { ok: false, message: '这组日程选择已经失效，请重新查询要调整的安排；本次没有修改。' };
        const listed = await calendar.listEvents({ date: candidate.date });
        if (!hasCompleteCalendarList(listed))
            return { ok: false, message: '暂时无法完整回读这场日程，尚未修改。' };
        const current = listed.data.find(event => event.id === candidate.eventId);
        if (!current)
            return { ok: false, message: '原日程已经变化或不在原日期，请重新查询，尚未修改。' };
        if (selectedUpdate) {
            const fresh=contextCandidate(current, selectedUpdate.displayOrder);
            if (listed.complete !== true || listed.data.filter(event=>event.id===candidate.eventId).length!==1 || current.readonly ||
                !fresh || (['title','date','startTime','endDate','endTime','location'] as const).some(field=>fresh[field]!==selectedUpdate[field]))
                return {ok:false,message:'原日程的时间或地点已经变化，请重新核对后再改。'};
        }
        return completeUpdate({ ...action, target: { kind: 'last_event', eventId: current.id } }, current, state, trackUpdate);
    }
    if (action.target.kind === "event_query") {
        const matches = await findEventsByStructuredQuery(action.target, state, calendar, { now, timezone });
        if (!matches.ok)
            return matches;
        if (matches.events.length === 0)
            return matches.similarCandidates?.length ? targetAmbiguity(matches.similarCandidates, "name_mismatch") : { ok: false, message: matches.emptyMessage || "没有找到匹配的日程。" };
        if (matches.events.length > 1)
            return targetAmbiguity(matches.events, "multiple");
        let current = matches.events[0];
        // 查询器已经回读真实日历，同一目标无需再次读取原日期。
        return completeUpdate(action, current, state, trackUpdate);
    }
    const resolved = resolveStateItemUpdate(action, state);
    if (!resolved.ok)
        return resolved;
    const snapshot = state.snapshot();
    const fromList = action.target.kind !== "last_event";
    const eventId = fromList && resolved.action.target.kind === "last_event" ? resolved.action.target.eventId : snapshot.last_event?.eventId;
    if (!eventId)
        return { ok: false, message: "没有找到刚才那个日程。" };
    const target = action.target;
    const item = target.kind === "recent_event_item" ? snapshot.recent_event_items?.find(item => item.itemNumber === target.itemNumber)
        : target.kind === "briefing_item" ? snapshot.briefing_items?.find(item => item.itemNumber === target.itemNumber) : snapshot.last_event;
    const executable: UpdateAction = { ...resolved.action, target: { kind: "last_event", eventId } };
    if (!changesTime(executable.patch) && !executable.adjustment && executable.patch.appendNotes === undefined && !trackUpdate && !readReminderTarget)
        return { ok: true, action: executable };
    if (!item?.date)
        return { ok: false, message: "原日程是哪一天？请先查询该日程，再修改时间。" };
    const listed = await calendar.listEvents({ date: item.date });
    if (!hasCompleteCalendarList(listed))
        return { ok: false, message: "无法完整读取原日程，尚未修改；请稍后再试。" };
    const current = listed.data.find(event => event.id === eventId);
    if (!current)
        return { ok: false, message: "没有读到原日程，尚未修改；请先查询核对日程。" };
    return completeUpdate(executable, current, state, trackUpdate);
}
// 追加备注先由本轮事实转为普通替换补丁，再沿用真实时长、提交进度和未知结果核验。
function completeUpdate(action: UpdateAction, current: FeishuCalendarEvent, state: ShortTermStateStore, trackUpdate = false): Resolved {
    const resolved = completeUpdateFields(action, current, state);
    if (!trackUpdate || !resolved.ok || resolved.action.type !== 'update_event' || resolved.noOpEvent || resolved.adjustmentCandidate)
        return resolved;
    const start = parseEventStart(current.start), end = parseEventStart(current.end), candidate = contextCandidate(current, 1);
    if (!candidate || !start.date || !start.startTime || !end.date || !end.startTime)
        return { ok: false, message: '原日程的起止时间还无法完整核对，尚未修改。' };
    const patch = resolved.action.patch;
    const expectedPatch = { ...patch, title: patch.title || current.title, date: patch.date || start.date, startTime: patch.startTime || start.startTime, endDate: patch.endDate || end.date, endTime: patch.endTime || end.startTime };
    const { notes: _notes, ...facts } = current;
    const event = { ...facts, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.location !== undefined ? { location: patch.location } : {}), start: expectedPatch.date + ' ' + expectedPatch.startTime, end: expectedPatch.endDate + ' ' + expectedPatch.endTime };
    return { ...resolved, adjustmentCandidate: candidate, expectedUpdate: { eventId: current.id, patch: expectedPatch, event } };
}
// 原修改计算保持独立，组合只增加写前事实记录，不重复计算追加或平移。
function completeUpdateFields(action: UpdateAction, current: FeishuCalendarEvent, state: ShortTermStateStore): Resolved {
    if ((action.adjustment || action.patch.appendNotes !== undefined) && state.snapshot().pending_resolution?.status === 'uncertain')
        return { ok: false, message: '上次修改的结果还需要核对，请先查询实际日历，别重复提交。' };
    if (action.patch.appendNotes !== undefined) {
        const merged = resolveAppendedNotes(action.patch, current);
        if (!merged.ok)
            return merged;
        const resolved = completeUpdate({ ...action, patch: merged.patch }, current, state);
        if (!resolved.ok || resolved.action.type !== 'update_event' || resolved.noOpEvent)
            return resolved;
        if (resolved.adjustmentCandidate && resolved.expectedUpdate) {
            const { notes: _notes, ...event } = resolved.expectedUpdate.event;
            return { ...resolved, expectedUpdate: { ...resolved.expectedUpdate, event, appendNotesHash: appendNotesHash(action.patch.appendNotes), ...(action.adjustment ? { adjustmentHash: relativeAdjustmentHash(action.adjustment) } : {}) } };
        }
        const patch = resolved.action.patch, start = parseEventStart(current.start), end = parseEventStart(current.end);
        if (!start.date || !start.startTime || !end.date || !end.startTime)
            return { ok: false, message: '原日程的起止时间还无法完整核对，我保留了原备注，尚未修改。' };
        const expectedPatch = { ...patch, title: patch.title || current.title, date: patch.date || start.date, startTime: patch.startTime || start.startTime, endDate: patch.endDate || end.date, endTime: patch.endTime || end.startTime };
        const { notes: _originalNotes, ...currentProof } = current;
        const expectedEvent = { ...currentProof, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.location !== undefined ? { location: patch.location } : {}), ...(patch.date && patch.startTime ? { start: patch.date + ' ' + patch.startTime } : {}), ...(patch.endDate && patch.endTime ? { end: patch.endDate + ' ' + patch.endTime } : {}) };
        return { ...resolved, adjustmentCandidate: contextCandidate(current, 1), expectedUpdate: { eventId: current.id, patch: expectedPatch, event: expectedEvent, appendNotesHash: appendNotesHash(action.patch.appendNotes) } };
    }
    const executable: UpdateAction = { ...action, target: { kind: "last_event", eventId: current.id } };
    if (!changesTime(action.patch) && !action.adjustment)
        return updateResult(executable, current);
    const original = calendarEventInterval(current);
    const start = parseEventStart(current.start), end = parseEventStart(current.end);
    if (!original || !current.end || !start.date || !start.startTime || !end.date || !end.startTime) {
        return { ok: false, message: "原日程的开始或结束时间无法确认，尚未修改；请先核对日程。" };
    }
    if (action.adjustment) {
        const delta = action.adjustment.minutes;
        const movedStart = dateTimeAt(original.startMinute + (action.adjustment.kind === 'shift' ? delta : 0));
        const movedEnd = dateTimeAt(original.endMinute + delta);
        if (!calendarEventInterval({ start: `${movedStart.date} ${movedStart.time}`, end: `${movedEnd.date} ${movedEnd.time}` }))
            return { ok: false, message: '调整后的结束时间需要晚于开始时间，尚未修改。' };
        const patch = { ...action.patch, date: movedStart.date, startTime: movedStart.time, endDate: movedEnd.date, endTime: movedEnd.time };
        const expectedPatch = { ...patch, title: patch.title || current.title };
        const expectedEvent = { ...current, ...(patch.title ? { title: patch.title } : {}), ...(patch.location !== undefined ? { location: patch.location } : {}), ...(patch.notes !== undefined ? { notes: patch.notes } : {}), start: `${patch.date} ${patch.startTime}`, end: `${patch.endDate} ${patch.endTime}` };
        return { ok: true, adjustmentCandidate: contextCandidate(current, 1), expectedUpdate: { eventId: current.id, patch: expectedPatch, event: expectedEvent }, action: { type: 'update_event', target: { kind: 'last_event', eventId: current.id }, patch } };
    }
    const patch = { ...action.patch, date: action.patch.date || start.date, startTime: action.patch.startTime || start.startTime };
    if (patch.endTime || patch.endDate) {
        patch.endTime ||= end.startTime;
        patch.endDate ||= patch.date !== start.date ? patch.date : end.date;
    }
    else {
        const movedStart = calendarEventInterval({ start: `${patch.date} ${patch.startTime}` });
        if (!movedStart)
            return { ok: false, message: "修改后的开始时间不合法，尚未修改。" };
        const movedEnd = dateTimeAt(movedStart.startMinute + original.endMinute - original.startMinute);
        patch.endDate = movedEnd.date;
        patch.endTime = movedEnd.time;
    }
    if (!calendarEventInterval({ start: `${patch.date} ${patch.startTime}`, end: `${patch.endDate} ${patch.endTime}` })) {
        return { ok: false, message: "结束时间需要晚于开始时间；跨日安排请明确结束日期，尚未修改。" };
    }
    return updateResult({ ...executable, patch }, current);
}
// 已回读且每个请求字段严格相同时不重复写；提醒变更仍须执行自己的同步。
function updateResult(action: UpdateAction, current: FeishuCalendarEvent): Resolved {
    const patch = action.patch;
    if (patch.reminderMinutes !== undefined || patch.reminderAtStart !== undefined)
        return { ok: true, action, reminderTarget: current };
    if (action.adjustment) return { ok: true, action };
    const start = parseEventStart(current.start), end = parseEventStart(current.end);
    const fullTime = (value?: string) => /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/.exec(value || '')?.[2];
    const exactTime = (value: unknown) => typeof value === 'string' && /^\d{2}:\d{2}$/.test(value) ? value + ':00' : value;
    const actual = { title: current.title, date: start.date, startTime: fullTime(current.start), endDate: end.date, endTime: fullTime(current.end), location: current.location, notes: current.notes };
    const fields = Object.keys(patch) as Array<keyof typeof actual & keyof typeof patch>;
    const unchanged = fields.length > 0 && fields.every(key => Object.hasOwn(actual, key) && actual[key] !== undefined && (['startTime', 'endTime'].includes(key) ? exactTime(actual[key]) === exactTime(patch[key]) : actual[key] === patch[key]));
    return { ok: true, action, ...(unchanged ? { noOpEvent: current } : {}) };
}
// 检查修改内容是否会改变日程占用的时间区间。
function changesTime(patch: UpdateEventPatch) {
    return Boolean(patch.date || patch.endDate || patch.startTime || patch.endTime);
}
// 用本地日历刻度做加法，避免本机时区改变跨日计算。
function dateTimeAt(minute: number) {
    const iso = new Date(minute * 60_000).toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 19).replace(/:00$/, "") };
}
// 核对全部已请求的可回读字段；缺失结束时间同样不能宣称核对通过。
export function verifyUpdateExecutionResult(action: CalendarAction, data: FeishuCalendarEvent | FeishuCalendarEvent[]): {ok:true} | {ok:false; message:string} {
    if (action.type !== "update_event" || Array.isArray(data))
        return { ok: true };
    const patch = action.patch;
    const start = parseEventStart(data.start), end = parseEventStart(data.end);
    if (action.target.kind === "last_event" && data.id !== action.target.eventId)
        return { ok: false, message: "飞书返回了不同的日程 ID。" };
    if (patch.title && data.title.trim() !== patch.title.trim())
        return { ok: false, message: "飞书返回的日程没有体现修改后的标题。" };
    if (patch.date && patch.startTime && (start.date !== patch.date || start.startTime !== patch.startTime.slice(0, 5)))
        return { ok: false, message: "飞书返回的日程没有体现修改后的时间。" };
    if (patch.endTime && (end.date !== (patch.endDate || patch.date) || end.startTime !== patch.endTime.slice(0, 5)))
        return { ok: false, message: "飞书返回的日程没有体现修改后的结束时间。" };
    if (patch.location !== undefined && data.location !== patch.location)
        return { ok: false, message: "飞书返回的日程没有体现修改后的地点。" };
    if (patch.notes !== undefined && data.notes !== patch.notes)
        return { ok: false, message: "飞书返回的日程没有体现修改后的备注。" };
    return { ok: true };
}
// 沿用已经展示给用户的事件编号，不用标题猜测另一个目标。
function resolveStateItemUpdate(action: UpdateAction, state: ShortTermStateStore): {ok:true;action:UpdateAction} | {ok:false;message:string} {
    if (action.target.kind === "briefing_item") {
        const result = resolveBriefingItemUpdate(action, state);
        return result.ok && result.action.type === "update_event" ? { ok: true, action: result.action } : result.ok ? { ok: false, message: "修改目标不合法。" } : result;
    }
    if (action.target.kind !== "recent_event_item")
        return { ok: true, action };
    const number = action.target.itemNumber;
    const item = state.snapshot().recent_event_items?.find(item => item.itemNumber === number);
    if (!item)
        return { ok: false, message: `没有找到刚才展示的日程里的第 ${number} 条。` };
    return { ok: true, action: { ...action, target: { kind: "last_event", eventId: item.eventId } } };
}
// 多场或名称不一致时只生成选择题，不在候选中自动挑选。
function targetAmbiguity(events: readonly FeishuCalendarEvent[], reason: 'multiple' | 'name_mismatch'): Resolved { const candidates = events.map((event, index) => contextCandidate(event, index + 1)).filter((item): item is ContextEventCandidate => !!item); if (!candidates.length || candidates.length > 8)
    return { ok: false, message: '匹配到的日程较多，请说明具体日期和原名称，尚未修改。' }; const resolution: BusinessResolution = { kind: 'target', candidateRefs: candidates.map(item => item.ref), reason }; return { ok: false, message: businessResolutionQuestion(resolution, candidates), resolution, candidates }; }
