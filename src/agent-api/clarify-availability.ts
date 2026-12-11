// 为只缺开始时间的会面查一个空档，交给既有的排期确认流程。
import { hasCompleteCalendarList } from '../calendar/read-completeness.js';
import { DEFAULT_EVENT_DURATION_MINUTES } from '../calendar/time-interval.js';
import type { ClarifyEventDraft } from '../contract/clarify-draft.js';
import { calendarFreeWindows } from '../scheduler/free-windows.js';
import { RANGE_PLAN_DEFAULTS } from '../scheduler/range-planner.js';
import { naturalDateLabel, type CalendarEventFormatOptions } from '../reply/event-format.js';
import type { PendingScheduleState } from '../state/index.js';
import { availabilitySearchWindows } from './availability-message.js';
import type { CalendarAgentRequest } from './types.js';
import { localPlanningTime } from './range-planning.js';

const DAY_WINDOWS = {
  morning: { startTime: '09:00', endTime: '12:00' },
  evening: { startTime: '18:00', endTime: '24:00' },
  daytime: { startTime: '09:00', endTime: '18:00' },
} as const;

// 只用原草案中已知的日期、地点、提醒和时长，查不到时保留原追问。
export async function suggestClarificationSlot(
  draft: ClarifyEventDraft | undefined, missing: readonly string[], id: string, input: CalendarAgentRequest,
): Promise<{ schedule: PendingScheduleState; reply: string } | undefined> {
  if (input.presentation !== 'wechat' || !input.now || missing.length !== 1 || missing[0] !== 'startTime' ||
      !draft?.title || !draft.date || draft.startTime || draft.endTime || draft.endDate || draft.unqualifiedStartTime) return;
  const current = localPlanningTime(input.now, input.timezone);
  if (draft.date < current.date) return;
  const options = input.state.snapshot();
  if (options.pending_schedule || options.pending_conflict || options.pending_delete || options.pending_plan || options.pending_memory ||
      options.pending_resolution || options.pending_image_draft ||
      options.conversation_context?.pending.some(item => item.id !== id)) return;
  const bounds = draft.preferredWindow === 'afternoon'
    ? availabilitySearchWindows({ preferredWindow: 'afternoon' }, input)[0]
    : DAY_WINDOWS[draft.preferredWindow || 'daytime'];
  if (!bounds) return;
  const durationMinutes = draft.durationMinutes ?? DEFAULT_EVENT_DURATION_MINUTES;
  const listed = await input.calendar.listEvents({ date: draft.date }).catch(() => undefined);
  if (!hasCompleteCalendarList(listed)) return;
  const windows = calendarFreeWindows(listed.data, {
    date: draft.date, ...bounds, notBefore: draft.date === current.date ? current.startTime : undefined,
    travelBufferMinutes: RANGE_PLAN_DEFAULTS.bufferMinutes,
  });
  const window = windows?.find(item => item.durationMinutes >= durationMinutes);
  if (!window) return;
  const end = new Date(Date.parse(`${draft.date}T${window.startTime}:00Z`) + durationMinutes * 60_000).toISOString();
  const schedule: PendingScheduleState = {
    date: draft.date, suggestedForClarification: id,
    options: [{ optionNumber: 1, items: [{
      itemNumber: 1, title: draft.title, date: draft.date, startTime: window.startTime,
      durationMinutes, endTime: end.slice(11, 16),
      ...(end.slice(0, 10) !== draft.date ? { endDate: end.slice(0, 10) } : {}),
      ...(draft.location ? { location: draft.location } : {}),
      ...(draft.notes !== undefined ? { notes: draft.notes } : {}),
      ...(draft.reminderMinutes !== undefined ? { reminderMinutes: draft.reminderMinutes } : {}),
      ...(draft.reminderAtStart ? { reminderAtStart: true } : {}),
    }] }],
  };
  return { schedule, reply: formatSuggestion(draft.date, draft.preferredWindow, window, input) };
}

// 把可用区间和建议开始时间分开，用户可以直接同意或另给一个钟点。
function formatSuggestion(date: string, period: ClarifyEventDraft['preferredWindow'], window: { startTime: string; endTime: string },
  options: CalendarEventFormatOptions): string {
  const day = naturalDateLabel(date, options).split('（')[0];
  const label = period ? { morning: '上午', afternoon: '下午', evening: '晚上' }[period] : '';
  return `${day}${label} ${window.startTime}–${window.endTime} 空着，就定 ${window.startTime} 吗？`;
}
