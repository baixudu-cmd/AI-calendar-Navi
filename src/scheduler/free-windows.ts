// 使用已完整读取的日历算空档。规划、约时间话术和早报能够共用占用扣减。
import { offlinePlace } from '../calendar/offline-place.js';
import { calendarDayInterval, calendarEventInterval } from '../calendar/time-interval.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';

type Block = { start: number; end: number };
type Window = Block & { midnight: number };
export type CalendarFreeWindow = { startTime: string; endTime: string; durationMinutes: number };
type FreeWindowInput = {
  date: string;
  startTime: string;
  endTime: string;
  notBefore?: string;
  travelBufferMinutes?: number;
};

// 从多个日期窗口扣除重叠、全天和跨日占用，开始时刻可按天对齐步长。
export function subtractBusyWindows<T extends Window>(windows: readonly T[], occupied: readonly Block[], step: number): T[] {
  const blocks = [...occupied].sort((left, right) => left.start - right.start || left.end - right.end);
  const result: T[] = [];
  for (const window of windows) {
    let cursor = window.start;
    const add = (end: number) => {
      const start = window.midnight + Math.ceil((cursor - window.midnight) / step) * step;
      if (start < end) result.push({ ...window, start, end });
    };
    for (const block of blocks) {
      if (block.end <= cursor) continue;
      if (block.start >= window.end) break;
      if (block.start > cursor) add(Math.min(block.start, window.end));
      cursor = Math.max(cursor, block.end);
      if (cursor >= window.end) break;
    }
    if (cursor < window.end) add(window.end);
  }
  return result;
}

// 结束时间可到午夜。没有确切结束时间的忙碌事项会让该次空档查询失败。
export function calendarFreeWindows(events: readonly FeishuCalendarEvent[], input: FreeWindowInput): CalendarFreeWindow[] | undefined {
  const day = calendarDayInterval(input.date);
  const from = clockMinute(input.startTime), to = clockMinute(input.endTime);
  const notBefore = input.notBefore === undefined ? 0 : clockMinute(input.notBefore);
  const buffer = input.travelBufferMinutes ?? 0;
  if (!day || from === undefined || to === undefined || notBefore === undefined || from >= to ||
      !Number.isSafeInteger(buffer) || buffer < 0 || buffer > 120) return;
  const start = day.startMinute + Math.max(from, notBefore), end = day.startMinute + to;
  if (start >= end) return [];
  const occupied: Block[] = [];
  for (const event of events) {
    if (!event || typeof event.start !== 'string') return;
    if (event.busy === false || event.status === 'cancelled' || event.status === 'canceled') continue;
    const allDay = Boolean(calendarDayInterval(event.start));
    if (!event.end && !allDay) return;
    const interval = calendarEventInterval({ start: event.start.replace('T', ' '), end: event.end?.replace('T', ' ') }, input.date);
    if (!interval) return;
    const padding = !allDay && offlinePlace(event) ? buffer : 0;
    occupied.push({ start: Math.floor(interval.startMinute) - padding, end: Math.ceil(interval.endMinute) + padding });
  }
  return subtractBusyWindows([{ midnight: day.startMinute, start, end }], occupied, 1)
    .map(window => ({
      startTime: formatClock(window.start - day.startMinute), endTime: formatClock(window.end - day.startMinute),
      durationMinutes: window.end - window.start,
    }));
}

// 把一天中的有效分钟数与钟点互转，避免运行机器的时区影响排序。
function clockMinute(clock: string): number | undefined {
  if (clock === '24:00') return 1440;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(clock)) return;
  const [hour, minute] = clock.split(':').map(Number);
  return hour * 60 + minute;
}

// 窗口的排他边界可以显示为当日 24:00。
function formatClock(minute: number): string {
  return String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
}
