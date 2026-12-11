// 保存最后一次可核实的单场日历变更，供同一个会话撤回。
import { calendarEventInterval } from '../calendar/time-interval.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import type { EventDraft } from '../contract/index.js';

type EventSnapshot = Pick<FeishuCalendarEvent, 'id' | 'title' | 'start' | 'end' | 'location' | 'notes' | 'busy' | 'reminderMinutes' | 'reminderAtStart'>;
export type CalendarUndo = {
  kind: 'create' | 'update';
  after: EventSnapshot;
  before?: EventSnapshot;
  status: 'ready' | 'awaiting_delete' | 'checking';
};

// 保留实际回执字段。重复系列、实例和全天日程暂不纳入单场撤回。
export function undoEventSnapshot(event: unknown): EventSnapshot | undefined {
  if (!event || typeof event !== 'object') return;
  const item = event as FeishuCalendarEvent;
  if (item.recurrence || ('seriesId' in item && item.seriesId) || item.recurrenceId || item.allDay || typeof item.id !== 'string' || !item.id || item.id.length > 500
      || typeof item.title !== 'string' || !item.title || item.title.length > 1000
      || typeof item.start !== 'string' || typeof item.end !== 'string' || !eventClock(item.start) || !eventClock(item.end)
      || !calendarEventInterval(item)) return;
  const { id, title, start, end, location, notes, busy, reminderMinutes, reminderAtStart } = item;
  if (location !== undefined && (typeof location !== 'string' || location.length > 2000)
      || notes !== undefined && (typeof notes !== 'string' || notes.length > 2000)
      || busy !== undefined && typeof busy !== 'boolean'
      || reminderAtStart !== undefined && typeof reminderAtStart !== 'boolean'
      || reminderMinutes !== undefined && !validReminderMinutes(reminderMinutes)) return;
  return { id, title, start, end, location, notes, busy, reminderMinutes, reminderAtStart };
}

// 从持久状态重建快照时重新核对，忽略不符合当前合同的旧记录。
export function normalizeCalendarUndo(value: unknown): CalendarUndo | undefined {
  if (!value || typeof value !== 'object') return;
  const { kind, after, before, status } = value as CalendarUndo;
  const current = undoEventSnapshot(after);
  const previous = undoEventSnapshot(before);
  if (!current || !['ready', 'awaiting_delete', 'checking'].includes(status)) return;
  if (kind === 'create') return { kind, after: current, status };
  if (kind === 'update' && previous?.id === current.id && status !== 'awaiting_delete' && restoreCalendarPatch(previous, current))
    return { kind, before: previous, after: current, status };
}

// 只有双方均有原始回执值的字段才允许复原。遇到未识别变更时保留原日程。
export function restoreCalendarPatch(before: EventSnapshot, after: EventSnapshot): Partial<EventDraft> | undefined {
  const patch: Partial<EventDraft> = {};
  if (before.busy !== after.busy) return;
  if (before.reminderAtStart !== after.reminderAtStart) {
    if (before.reminderAtStart === undefined || after.reminderAtStart === undefined) return;
    patch.reminderAtStart = before.reminderAtStart;
  }
  if (JSON.stringify(before.reminderMinutes) !== JSON.stringify(after.reminderMinutes)) {
    if (before.reminderMinutes === undefined || after.reminderMinutes === undefined) return;
    patch.reminderMinutes = before.reminderMinutes;
  }
  for (const key of ['title', 'location', 'notes'] as const) {
    if (before[key] === after[key]) continue;
    if (before[key] === undefined || after[key] === undefined) return;
    patch[key] = before[key];
  }
  if (before.start !== after.start || before.end !== after.end) {
    const start = eventClock(before.start), end = eventClock(before.end);
    if (!start || !end) return;
    patch.date = start.date;
    patch.startTime = start.time;
    patch.endDate = end.date;
    patch.endTime = end.time;
  }
  return Object.keys(patch).length ? patch : undefined;
}

// 比较完整受管字段。会话快照不能覆盖其他渠道后来做的修改。
export function sameUndoEvent(expected: EventSnapshot, value: FeishuCalendarEvent): boolean {
  const current = undoEventSnapshot(value);
  return Boolean(current && JSON.stringify(current) === JSON.stringify(expected));
}

// 按适配器精度还原本地年月日与钟点，不从文本或当前时区猜测。
export function eventClock(value: string | undefined): { date: string; time: string } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})[ T]((?:[01]\d|2[0-3]):[0-5]\d)(?::00)?$/u.exec(value || '');
  return match ? { date: match[1], time: match[2] } : undefined;
}

// 持久回执只接受有限的提前量；未知提醒字段会挡住撤回。
function validReminderMinutes(value: number | number[]): boolean {
  const values = Array.isArray(value) ? value : [value];
  return values.length <= 3 && values.every(minutes => Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440);
}
