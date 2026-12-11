// 日历时间区间：供冲突检查、排程和飞书默认时长共用，比较已归一化的本地日期时间。

export const DEFAULT_EVENT_DURATION_MINUTES = 60;
const MINUTES_PER_DAY = 24 * 60;

export type CalendarTimeInterval = {
  startMinute: number;
  endMinute: number;
};

// 返回当天零点到次日零点的区间，结束边界不包含在内。
export function calendarDayInterval(date: string): CalendarTimeInterval | null {
  const start = readCalendarTime(date);
  if (!start?.allDay) return null;
  return { startMinute: start.minute, endMinute: start.minute + MINUTES_PER_DAY };
}

// 全天事件使用排他结束日期；未给结束时间时，全天默认一天，定时事件默认一小时。
export function calendarEventInterval(
  event: { start: string; end?: string },
  fallbackDate?: string,
): CalendarTimeInterval | null {
  const start = readCalendarTime(event.start, fallbackDate);
  if (!start) return null;
  const end = event.end ? readCalendarTime(event.end, fallbackDate) : undefined;
  if (event.end && !end) return null;
  const endMinute = end?.minute ?? start.minute + (start.allDay ? MINUTES_PER_DAY : DEFAULT_EVENT_DURATION_MINUTES);
  if (endMinute <= start.minute) return null;
  return { startMinute: start.minute, endMinute };
}

// 相邻但不重叠的区间不构成冲突。
export function calendarIntervalsOverlap(left: CalendarTimeInterval, right: CalendarTimeInterval): boolean {
  return left.startMinute < right.endMinute && right.startMinute < left.endMinute;
}

// 用 UTC 数值表示本地日历刻度，避免运行机器时区改变比较结果。
function readCalendarTime(value: string, fallbackDate?: string): { minute: number; allDay: boolean } | null {
  const text = fallbackDate && /^\d{2}:\d{2}(?::\d{2})?$/.test(value) ? `${fallbackDate} ${value}` : value;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText ?? 0);
  const minute = Number(minuteText ?? 0);
  const second = Number(secondText ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return { minute: date.getTime() / 60000, allDay: hourText === undefined };
}
