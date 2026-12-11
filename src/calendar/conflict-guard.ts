// 写入前核对完整时间区间：创建比较远端和同批事项，修改排除自身；查询失败时不写入。
import { expandRecurringDraft } from "./recurrence-expansion.js";
import { hasCompleteCalendarList } from "./read-completeness.js";
import { CALENDAR_CAPABILITIES } from "../config/calendar-capabilities.js";
import type { CalendarAdapter } from "./action-executor.js";
import type { FeishuCalendarEvent } from "./feishu/types.js";
import { calendarEventInterval, calendarIntervalsOverlap, type CalendarTimeInterval } from "./time-interval.js";
import type { CalendarAction, EventDraft } from "../contract/index.js";
import type { PendingConflictItemState } from "../state/index.js";

type ProposedEvent = { title: string; interval: CalendarTimeInterval; excludeId?: string };
export type CreateConflictCheckResult = { ok: true; conflicts: PendingConflictItemState[]; baselineIds?: string[]; dayEvents?: FeishuCalendarEvent[] } | { ok: false; message: string };

// 继续使用既有创建确认合同；修改冲突只阻止本次修改，不伪造已写入状态。
export async function detectCreateConflicts(action: CalendarAction, calendar: CalendarAdapter, includeVerifiedDay = false): Promise<CreateConflictCheckResult> {
  const prepared = proposedEvents(action);
  if (!prepared.ok) return prepared;
  const proposed = prepared.events;
  if (proposed.length === 0) return { ok: true, conflicts: [] };
  for (let index = 0; index < proposed.length; index++) {
    const current = proposed[index];
    for (const other of proposed.slice(index + 1)) {
      if (calendarIntervalsOverlap(current.interval, other.interval)) return { ok: false, message: `这批安排中的“${current.title}”与“${other.title}”时间重叠，尚未创建，请先调整时间。` };
    }
  }
  const startDate = dateAt(Math.min(...proposed.map(item => item.interval.startMinute)));
  const endDate = dateAt(Math.max(...proposed.map(item => item.interval.endMinute)) - 1 / 60_000);
  const listed = await calendar.listEvents(startDate === endDate ? { date: startDate } : { range: { startDate, endDate } });
  if (!listed.ok) return { ok: false, message: listed.message };
  if (!hasCompleteCalendarList(listed)) return { ok: false, message: "这次没能读全日历，暂时无法确认有没有冲突。请稍后再试。" };
  const conflicts: PendingConflictItemState[] = [];
  for (const item of proposed) {
    for (const existing of listed.data) {
      if (existing.id === item.excludeId || existing.busy === false) continue;
      const interval = calendarEventInterval(existing, startDate === endDate ? startDate : undefined);
      if (!existing.id || !interval) return { ok: false, message: "已有日程的时间无法确认，尚未写入；请先重新查询日历。" };
      if (calendarIntervalsOverlap(item.interval, interval)) conflicts.push({ existingEventId: existing.id, title: existing.title, start: existing.start });
    }
  }
  if (action.type === "update_event" && conflicts.length > 0) return { ok: false, message: `修改后的时间与“${conflicts[0].title}”（${conflicts[0].start}）冲突，尚未修改，请选择其他时间。` };
  return {
    ok: true, conflicts: dedupeConflicts(conflicts), baselineIds: listed.data.map(event => event.id),
    ...(includeVerifiedDay && startDate === endDate && listed.complete === true ? { dayEvents: listed.data } : {}),
  };
}

// 只处理已经由上游补齐的日期与时间，不在这里猜测自然语言含义。
function proposedEvents(action: CalendarAction): { ok: true; events: ProposedEvent[] } | { ok: false; message: string } {
  let drafts: Array<Partial<EventDraft>> = [];
  let excludeId: string | undefined;
  if (action.type === "create_event") drafts = [action.event];
  if (action.type === "create_recurring_event") {
    const endDate=new Date(Date.parse(action.event.date+"T00:00:00Z")+(CALENDAR_CAPABILITIES.recurringConflictDays-1)*86400000).toISOString().slice(0,10);
    try { drafts=expandRecurringDraft(action.event,{startDate:action.event.date,endDate}); } catch { return {ok:false,message:"重复日程的日期、星期或时长不一致，尚未创建，请先核对首次日期和重复规则。"}; }
  }
  if (action.type === "create_events") drafts = action.events;
  if (action.type === "update_event") {
    if (!action.patch.date && !action.patch.startTime && !action.patch.endTime && !action.patch.endDate) return { ok: true, events: [] };
    if (action.target.kind !== "last_event") return { ok: false, message: "修改目标尚未确认，尚未写入。" };
    excludeId = action.target.eventId;
    drafts = [action.patch];
  }
  const events: ProposedEvent[] = [];
  for (const draft of drafts) {
    if (draft.endDate && !draft.endTime) return { ok: false, message: "跨日安排还需要结束时间，尚未写入。" };
    const interval = draft.date && draft.startTime ? calendarEventInterval({ start: `${draft.date} ${draft.startTime}`, end: draft.endTime ? `${draft.endDate || draft.date} ${draft.endTime}` : undefined }) : null;
    if (!interval || (action.type === "update_event" && !draft.endTime)) return { ok: false, message: "日程的开始或结束时间无法确认，尚未写入；跨日安排请明确结束日期。" };
    events.push({ title: draft.title || "待修改日程", interval, ...(excludeId ? { excludeId } : {}) });
  }
  return { ok: true, events };
}

// UTC 刻度只表示已经归一化的本地日期，不依赖本机时区。
function dateAt(minute: number): string {
  return new Date(minute * 60_000).toISOString().slice(0, 10);
}

// 同一远端冲突只展示一次。
function dedupeConflicts(conflicts: PendingConflictItemState[]): PendingConflictItemState[] {
  const seen = new Set<string>();
  return conflicts.filter(item => {
    const key = `${item.existingEventId}:${item.start}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
