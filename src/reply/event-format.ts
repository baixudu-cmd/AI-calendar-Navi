// 日程展示格式器：把日历 adapter 返回的稳定日期、时间和标题转成用户可读文本。

import type { ReplyPresentation } from '../dialogue/reply-types.js';
import { calendarDayInterval, calendarEventInterval } from '../calendar/time-interval.js';

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;

export type CalendarEventForReply = {
  id: string;
  title: string;
  start?: string;
  end?: string;
  location?: string;
  notes?: string;
  busy?: boolean;
};

export type CalendarEventFormatOptions = {
  presentation?: ReplyPresentation;
  fallbackDate?: string;
  details?: boolean;
  natural?: boolean;
  now?: string;
  timezone?: string;
};

// 回读确认无需修改时，只说明实际日程的当前值。
export function formatUnchangedUpdateReply(
  event: CalendarEventForReply,
  patch: Partial<Record<'title' | 'location' | 'date' | 'startTime' | 'endDate' | 'endTime' | 'notes', unknown>>,
  options: CalendarEventFormatOptions & { presentation?: ReplyPresentation } = {},
): string {
  if (options.presentation !== 'wechat') {
    const current = formatCalendarEventDetail(event, { ...options, natural: true, details: true });
    return '这场日程已经是' + current + '，没有再次修改。';
  }
  const details: string[] = [];
  if (patch.title !== undefined) details.push('标题还是“' + event.title + '”。');
  if (patch.location !== undefined) {
    details.push(event.location === undefined ? '我还没查到这场的地点。' :
      event.location === '' ? '地点还没填。' : '地点还是“' + event.location + '”。');
  }
  const naturalOptions = { ...options, natural: true, details: true };
  if (patch.date !== undefined || patch.startTime !== undefined || patch.endDate !== undefined || patch.endTime !== undefined) {
    const interval = formatCalendarEventDetail({ ...event, title: '', location: undefined, busy: undefined }, naturalOptions);
    details.push('时间还是' + interval.trim() + '。');
  }
  if (patch.notes !== undefined) {
    details.push(event.notes === undefined ? '我还没查到这场的备注。' :
      event.notes === '' ? '备注还没填。' : '备注还在：\n' + event.notes);
  }
  if (!details.length) return '这场日程已经是' + formatCalendarEventDetail(event, naturalOptions) + '，不用再改。';
  return (patch.title === undefined ? '“' + event.title + '”的' : '') + details.join('\n');
}

// 格式化只有日期的标题标签，供早晚报标题复用。
export function formatCalendarDateLabel(dateText: string): string {
  const stableDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText);
  if (!stableDate) return dateText;

  return formatDateLabel(stableDate[1], stableDate[2], stableDate[3]);
}

// 格式化单条日程详情；只接受稳定日期时间或 fallback 日期加时间。
export function formatCalendarEventDetail(event: CalendarEventForReply, options: CalendarEventFormatOptions = {}): string {
  if (options.details || options.natural) return formatDetailedEvent(event, options);
  const stableStart = formatStableStart(event.start, options.fallbackDate);
  if (!stableStart) return event.title;

  return `${stableStart} ${event.title}`;
}

// 格式化列表里的单条日程，并添加序号前缀。
export function formatCalendarEventLine(
  event: CalendarEventForReply,
  index: number,
  options: CalendarEventFormatOptions = {},
): string {
  return `${index}. ${formatCalendarEventDetail(event, options)}`;
}

// 日报标题已有日期，同一天的日程只显示开始钟点。跨日项目保留明确日期。
export function formatBriefingEventLine(event: CalendarEventForReply, index: number, day: string, options: CalendarEventFormatOptions): string {
  if (options.presentation !== 'wechat') return formatCalendarEventLine(event, index, { fallbackDate: day });
  const start = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::00)?$/u.exec(event.start || '');
  if (start?.[1] === day && (!event.end || event.end.startsWith(day + ' ') || event.end.startsWith(day + 'T'))) {
    return `${index}. ${start[2]} ${event.title}`;
  }
  if (event.start === day) {
    const dayInterval = calendarDayInterval(day);
    const eventInterval = calendarEventInterval({ start: day, end: event.end });
    if (dayInterval && (!event.end || eventInterval?.endMinute === dayInterval.endMinute)) return `${index}. 全天 ${event.title}`;
  }
  return formatCalendarEventLine(event, index, { ...options, fallbackDate: day, natural: true });
}

// 只把 adapter 的结构化日期时间转成中文日期；不从自然语言里猜时间。
function formatStableStart(start: string | undefined, fallbackDate: string | undefined): string | undefined {
  if (!start) return undefined;

  const fullDateTime = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(start);
  if (fullDateTime) {
    return formatDateTime(fullDateTime[1], fullDateTime[2], fullDateTime[3], fullDateTime[4], fullDateTime[5]);
  }

  const timeOnly = /^(\d{2}):(\d{2})$/.exec(start);
  const stableFallbackDate = fallbackDate ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(fallbackDate) : undefined;
  if (timeOnly && stableFallbackDate) {
    return formatDateTime(stableFallbackDate[1], stableFallbackDate[2], stableFallbackDate[3], timeOnly[1], timeOnly[2]);
  }

  return undefined;
}

// 生成中文日期、星期和时间。
function formatDateTime(yearText: string, monthText: string, dayText: string, hourText: string, minuteText: string): string {
  return `${formatDateLabel(yearText, monthText, dayText)} ${hourText}:${minuteText}`;
}

// 生成中文日期和星期。
function formatDateLabel(yearText: string, monthText: string, dayText: string): string {
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];

  return `${year}年${month}月${day}日 ${weekday}`;
}

// 根据本轮时区计算日期标签，不根据服务器本机日期解释“明天”。
export function localToday(now: string | undefined, timezone = "Asia/Shanghai"): string | undefined {
  if (!now || !Number.isFinite(Date.parse(now))) return undefined;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now));
    return ["year", "month", "day"].map(type => parts.find(item => item.type === type)?.value).join("-");
  } catch { return undefined; }
}

// 日期校验使用真实日历，防止二月三十日等文本进入自然标签。
function dateMinute(value: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const parsed = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? parsed / 60000 : undefined;
}

// 相对标签始终附具体日期，方便用户核对跨周和跨年安排。
export function naturalDateLabel(date: string, options: CalendarEventFormatOptions = {}): string {
  const day = dateMinute(date); if (day === undefined) return date;
  const current = localToday(options.now, options.timezone), today = current ? dateMinute(current) : undefined;
  const value = new Date(day * 60000), monthDay = `${value.getUTCMonth() + 1}月${value.getUTCDate()}日`;
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][value.getUTCDay()];
  if (today !== undefined) {
    const difference = (day - today) / 1440;
    if (difference >= 0 && difference <= 2) return ["今天", "明天", "后天"][difference] + `（${monthDay}）`;
    const monday = today - (new Date(today * 60000).getUTCDay() + 6) % 7 * 1440;
    if (day >= monday + 7 * 1440 && day < monday + 14 * 1440) return `下周${weekday}（${monthDay}）`;
  }
  return `${current && current.slice(0, 4) === date.slice(0, 4) ? "" : value.getUTCFullYear() + "年"}${monthDay}（周${weekday}）`;
}

// 日期范围从实际查询参数生成，不能把空结果解释为整周都有空。
export function formatCalendarQueryLabel(query: { date?: string; range?: { startDate: string; endDate: string } }, options: CalendarEventFormatOptions = {}): string {
  if (query.date) return options.natural ? naturalDateLabel(query.date, options) : formatCalendarDateLabel(query.date);
  if (!query.range) return "这段时间";
  const { startDate, endDate } = query.range;
  if (startDate === endDate) return options.natural ? naturalDateLabel(startDate, options) : formatCalendarDateLabel(startDate);
  if (!options.natural) return `${formatCalendarDateLabel(startDate)}至${formatCalendarDateLabel(endDate)}`;
  const start = dateMinute(startDate), end = dateMinute(endDate), current = localToday(options.now, options.timezone), today = current ? dateMinute(current) : undefined;
  if (start !== undefined && end !== undefined && today !== undefined) {
    const monday = today - (new Date(today * 60000).getUTCDay() + 6) % 7 * 1440;
    if (start === monday + 7 * 1440 && end === monday + 13 * 1440) {
      const first = new Date(start * 60000), last = new Date(end * 60000);
      const endLabel = first.getUTCMonth() === last.getUTCMonth() ? `${last.getUTCDate()}日` : `${last.getUTCMonth() + 1}月${last.getUTCDate()}日`;
      return `下周（${first.getUTCMonth() + 1}月${first.getUTCDate()}日至${endLabel}）`;
    }
  }
  return `${naturalDateLabel(startDate, options)}至${naturalDateLabel(endDate, options)}`;
}

// 新回复按实际返回的起止和地点展示；缺少结束时间时不补默认时长。
function formatDetailedEvent(event: CalendarEventForReply, options: CalendarEventFormatOptions): string {
  const start = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(event.start || "");
  const end = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(event.end || "");
  let when = start ? `${options.natural ? naturalDateLabel(start[1], options) : formatCalendarDateLabel(start[1])} ${start[2]}` : formatStableStart(event.start, options.fallbackDate);
  if (start && end) when += start[1] === end[1] ? `—${end[2]}` : `至${options.natural ? naturalDateLabel(end[1], options) : formatCalendarDateLabel(end[1])} ${end[2]}`;
  if (!when && event.start && dateMinute(event.start) !== undefined) {
    when = (options.natural ? naturalDateLabel(event.start, options) : formatCalendarDateLabel(event.start)) + " 全天";
    if (event.end && dateMinute(event.end) !== undefined && dateMinute(event.end)! - dateMinute(event.start)! > 1440) {
      const lastDay = new Date((dateMinute(event.end)! - 1440) * 60000).toISOString().slice(0, 10);
      when = `${options.natural ? naturalDateLabel(event.start, options) : formatCalendarDateLabel(event.start)}至${options.natural ? naturalDateLabel(lastDay, options) : formatCalendarDateLabel(lastDay)} 全天`;
    }
  }
  return `${when ? when + " " : ""}${event.title}${event.location ? "（" + event.location + "）" : ""}${event.busy === false ? "（不占用时间）" : ""}`;
}
