// 根据已经回读的真实日历计算冲突备选，确认时核对原话与最新占用。
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import { DEFAULT_EVENT_DURATION_MINUTES } from '../calendar/time-interval.js';
import type { EventDraft } from '../contract/index.js';
import { calendarFreeWindows } from '../scheduler/free-windows.js';
import { RANGE_PLAN_DEFAULTS } from '../scheduler/range-planner.js';
import type { PendingConflictSlot, PendingConflictState } from '../state/index.js';
import { availabilitySearchWindows } from './availability-message.js';
import { localPlanningTime } from './range-planning.js';
import { canAcceptScheduleChoice, readScheduleChoiceEvidence } from './schedule-choice.js';
import type { CalendarAgentRequest } from './types.js';

// 钟点只用于同一天内的排序和时长计算。
function minute(time: string) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

// 日期、地点、标题、提醒等字段不受备选影响，备选保持原时长。
function clock(minute: number) {
  return String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
}

// 每段真实空档最多给一个接近原时间的选择，已确认时段偏好优先。
export function conflictAlternatives(event: EventDraft, events: readonly FeishuCalendarEvent[] | undefined,
  input: CalendarAgentRequest): PendingConflictSlot[] {
  if (!events || event.endDate && event.endDate !== event.date) return [];
  const current = localPlanningTime(input.now, input.timezone);
  if (event.date < current.date) return [];
  const original = minute(event.startTime);
  const duration = event.endTime ? minute(event.endTime) - original : DEFAULT_EVENT_DURATION_MINUTES;
  const candidates: { start: number; preference: number }[] = [];
  for (const bound of availabilitySearchWindows({}, { ...input, text: event.title + '\n' + input.text }, true)) {
    const free = calendarFreeWindows(events, {
      date: event.date, ...bound, notBefore: event.date === current.date ? current.startTime : undefined,
      travelBufferMinutes: RANGE_PLAN_DEFAULTS.bufferMinutes,
    });
    if (!free) return [];
    for (const slot of free) {
      if (slot.durationMinutes < duration) continue;
      const start = Math.min(Math.max(original, minute(slot.startTime)), minute(slot.endTime) - duration);
      if (start !== original) candidates.push({ start, preference: bound.preference ?? 0 });
    }
  }
  return candidates.sort((a, b) => b.preference - a.preference || Math.abs(a.start - original) - Math.abs(b.start - original) || a.start - b.start)
    .slice(0, 2).map(({ start }) => ({ startTime: clock(start), endTime: clock(start + duration) }));
}

// 序号或钟点必须唯一指向工具选中的备选；缺少证据时不能改时间。
export function matchesConflictChoice(source: string, pending: PendingConflictState, optionNumber?: 1 | 2) {
  if (!canAcceptScheduleChoice(source) || pending.action.type !== 'create_event') return false;
  const { numbers, clocks, range, matchesClock } = readScheduleChoiceEvidence(source);
  const candidates = pending.alternatives ?? [];
  const matches = (start: string, end?: string) => clocks.length === 0 ||
    (matchesClock(start, clocks[0]) && (clocks.length === 1 || range && end !== undefined && matchesClock(end, clocks[1])));
  if (optionNumber === undefined)
    return numbers.length === 0 && matches(pending.action.event.startTime, pending.action.event.endTime);
  const candidate = candidates[optionNumber - 1];
  return Boolean(candidate) && (numbers.length > 0 || clocks.length > 0) &&
    (numbers.length === 0 || numbers.length === 1 && numbers[0] === optionNumber) &&
    matches(candidate.startTime, candidate.endTime);
}

// 重新读取时，空档可能被占用，今天的原候选也可能已过去。
export function stillAvailableConflictSlot(event: EventDraft, slot: PendingConflictSlot,
  events: readonly FeishuCalendarEvent[] | undefined, now: string | undefined, timezone: string | undefined) {
  if (!events) return false;
  const current = localPlanningTime(now, timezone);
  if (event.date < current.date || event.date === current.date && slot.startTime < current.startTime) return false;
  const free = calendarFreeWindows(events, {
    date: event.date, ...slot, travelBufferMinutes: RANGE_PLAN_DEFAULTS.bufferMinutes,
  });
  return free?.some(window => window.startTime === slot.startTime && window.endTime === slot.endTime) ?? false;
}
