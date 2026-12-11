// 从个人日历空档生成能直接转发的消息，沿用排程冲突与通勤缓冲计算。
import { hasCompleteCalendarList } from '../calendar/read-completeness.js';
import type { CalendarAction } from '../contract/index.js';
import { calendarFreeWindows } from '../scheduler/free-windows.js';
import { localPlanningTime } from './range-planning.js';
import type { CalendarAgentRequest } from './types.js';

type Query = Extract<CalendarAction, { type: 'draft_availability_message' }>;
type WindowQuery = Pick<Query, 'preferredWindow' | 'startTime' | 'endTime'>;
type WindowName = NonNullable<Query['preferredWindow']>;
type Window = { startTime: string; endTime: string; preference?: number };
const middayStart = '12:00';
const afternoonStart = '13:30';
const windows: Record<WindowName, Window> = {
  morning: { startTime: '09:00', endTime: middayStart },
  afternoon: { startTime: afternoonStart, endTime: '18:00' },
  evening: { startTime: '18:00', endTime: '21:00' },
};
const defaultMeetingMinutes = 30;
const travelBufferMinutes = 15;
const weekdayLabel = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', weekday: 'short' });

// 只在本轮明确提到对应对象时使用专属偏好，英文名称按完整词匹配。
function subjectApplies(text: string, subject: string | undefined): boolean {
  if (!subject) return true;
  const name = subject.normalize('NFKC').toLowerCase();
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
    const beforeWord = /[a-z0-9_]/u.test(name[0]) && /[a-z0-9_]/u.test(text[i - 1] || '');
    const afterWord = /[a-z0-9_]/u.test(name.at(-1) || '') && /[a-z0-9_]/u.test(text[i + name.length] || '');
    if (!beforeWord && !afterWord) return true;
  }
  return false;
}

// 下午默认从午休后开始。本轮给出的钟点优先，其次才看已确认的午间边界。
export function availabilitySearchWindows(query: WindowQuery, input: CalendarAgentRequest, splitAtLunch = false): Window[] {
  const text = input.text.normalize('NFKC').toLowerCase();
  const memories = input.secretaryContext?.confirmedMemory?.entries.map(entry => entry.memory).filter(memory =>
    memory.kind !== 'alias' && subjectApplies(text, memory.subject)) ?? [];
  const earliest = memories.flatMap(memory => memory.kind === 'time_boundary' && memory.earliestStart ? [memory.earliestStart] : []).sort().at(-1);
  const latest = memories.flatMap(memory => memory.kind === 'time_boundary' && memory.latestEnd ? [memory.latestEnd] : []).sort().at(0);
  const preferences = new Map<WindowName, number>();
  for (const memory of memories) {
    if (memory.kind !== 'time_window') continue;
    const weight = memory.subject ? 2 : 1;
    preferences.set(memory.window, (preferences.get(memory.window) ?? 0) + (memory.mode === 'prefer' ? weight : -weight));
  }
  const first = query.startTime ?? earliest;
  const last = query.endTime ?? latest;
  const includesMidday = (first !== undefined && first >= middayStart && first < afternoonStart) ||
    (last !== undefined && last > middayStart && last <= afternoonStart);
  const periods = includesMidday ? { ...windows, afternoon: { ...windows.afternoon, startTime: middayStart } } : windows;
  const requested = query.preferredWindow ? periods[query.preferredWindow] : undefined;
  const defaultEnd = (preferences.get('evening') ?? 0) > 0 ? '21:00' : '18:00';
  const startTime = query.startTime ?? [requested?.startTime || '09:00', earliest || '00:00'].sort().at(-1)!;
  const endTime = query.endTime ?? [requested?.endTime || defaultEnd, latest || '23:59'].sort()[0];
  if (startTime >= endTime) return [];
  if (requested || !splitAtLunch && !preferences.size || query.startTime || query.endTime) return [{ startTime, endTime }];
  return (Object.entries(periods) as [WindowName, Window][])
    .sort(([left], [right]) => (preferences.get(right) ?? 0) - (preferences.get(left) ?? 0))
    .map(([name, window]) => ({
      startTime: window.startTime > startTime ? window.startTime : startTime,
      endTime: window.endTime < endTime ? window.endTime : endTime,
      ...(splitAtLunch ? { preference: preferences.get(name) ?? 0 } : {}),
    }))
    .filter(window => window.startTime < window.endTime);
}

// 日期和周几分别排，微信复制出去也能一眼看清时间。
function formatDay(date: string): string {
  const [, month, day] = date.split('-');
  return `${Number(month)}/${Number(day)}（${weekdayLabel.format(new Date(date + 'T00:00:00Z'))}）`;
}

// 同一轮保留多个日期的选择，再补同一天的次选，防止一屏都是同一天。
function chooseOptions(options: string[][]): string[] {
  const first = options.flatMap(day => day[0] ? [day[0]] : []);
  const remaining = options.flatMap(day => day.slice(1));
  return [...first, ...remaining].slice(0, 3);
}

// 所有空档都来自完整日历回执。输出只含时段，不带占用原因、地点、会议标题和参与人。
export async function draftAvailabilityMessage(query: Query, input: CalendarAgentRequest) {
  const reply = (ok: boolean, text: string) => ({ ok, reply: text, actionType: query.type, calendarChanged: false as const });
  let current;
  try { current = localPlanningTime(input.now, input.timezone); }
  catch { return reply(false, '我没能核对日历时区。先确认一下你说的是哪个时区。'); }
  const days = query.dates.filter(date => date >= current.date);
  if (!days.length) return reply(false, '这几天已经过了。你想让我查接下来哪几天？');
  const bounds = availabilitySearchWindows(query, input);
  if (!bounds.length) return reply(false, '按你给的时段排不开。你可以再给我一个时间范围。');
  let listed;
  try {
    listed = await input.calendar.listEvents(days.length === 1 ? { date: days[0] } : { range: { startDate: days[0], endDate: days.at(-1)! } });
  } catch { return reply(false, '我暂时查不到完整日历，等能核对空档了再给你一段话。'); }
  if (!hasCompleteCalendarList(listed)) return reply(false, '我暂时查不到完整日历，等能核对空档了再给你一段话。');

  const byDay: string[][] = [];
  for (const date of days) {
    const day: string[] = [];
    for (const window of bounds) {
      const free = calendarFreeWindows(listed.data, { date, ...window, travelBufferMinutes,
        ...((date === current.date) && { notBefore: current.startTime }) });
      if (!free) return reply(false, '有条日程的时间还没核清，暂时没法确定这段空档。');
      for (const slot of free) {
        if (slot.durationMinutes < (query.durationMinutes ?? defaultMeetingMinutes)) continue;
        day.push(`${formatDay(date)}${slot.startTime}–${slot.endTime}`);
      }
    }
    byDay.push(day);
  }
  const choices = chooseOptions(byDay);
  if (!choices.length) return reply(true, '这几段我排不开，你看还方便约哪天？');
  const question = choices.length === 1 ? '这个时间方便吗？' : '你看哪个时间方便？';
  return reply(true, `我 ${choices.join('、')} 有空，${question}`);
}
