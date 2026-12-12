// 日程展示格式器：把日历 adapter 返回的稳定日期、时间和标题转成用户可读文本。

import type { ObservedWrite } from '../agent-api/conversation-calendar.js';
import type { ReplyPresentation } from '../dialogue/reply-types.js';
import { calendarDayInterval, calendarEventInterval, calendarIntervalsOverlap, type CalendarTimeInterval } from '../calendar/time-interval.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import { offlinePlace } from '../calendar/offline-place.js';
import { calendarFreeWindows, type CalendarFreeWindow } from '../scheduler/free-windows.js';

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

// 微信日报每项只占一行，同一天省去重复日期，跨日仍显示起止日期。
export function formatBriefingEventLine(event: CalendarEventForReply, index: number, day: string, options: CalendarEventFormatOptions): string {
  if (options.presentation !== 'wechat') return formatCalendarEventLine(event, index, { fallbackDate: day });
  const start = readBriefingClock(event.start, day);
  const interval = briefingInterval(event, day);
  const end = interval ? readBriefingClock(event.end, day) : undefined;
  const title = singleLine(event.title);
  const place = briefingPlace(event);
  const suffix = place ? ` · ${place}` : '';
  if (start?.day === day && (!end || end.day === day)) return `${index}. ${start.clock}${end ? `—${end.clock}` : ''} ${title}${suffix}`;
  if (event.start === day) {
    const dayInterval = calendarDayInterval(day);
    if (dayInterval && (!event.end || interval?.endMinute === dayInterval.endMinute)) return `${index}. 全天 ${title}${suffix}`;
  }
  const detail = formatCalendarEventDetail({
    id: event.id, title,
    start: start ? `${start.day} ${start.clock}` : dateMinute(event.start || '') !== undefined ? event.start : undefined,
    end: end ? `${end.day} ${end.clock}` : interval ? event.end : undefined,
  }, {
    ...options, fallbackDate: day, natural: true,
  });
  return `${index}. ${detail}${suffix}`;
}

// 早晚报共用短行和风险提示，避免主动推送和用户主动查询说法不一致。
export function formatWechatBriefingAgenda(
  events: readonly FeishuCalendarEvent[], day: string, today: string,
  options: CalendarEventFormatOptions & { completeCalendar?: boolean },
): string {
  const label = day === today ? '今天' : dateMinute(day) === (dateMinute(today) ?? -Infinity) + 1440 ? '明天' : '当天';
  return formatWechatDayAgenda(events, day, label, options);
}

// 单日查询和早晚报使用同一份已核对日程，部分读取只报告看到的内容。
export function formatWechatDayAgenda(
  events: readonly FeishuCalendarEvent[], day: string, label: string,
  options: CalendarEventFormatOptions & { completeCalendar?: boolean },
): string {
  const complete = options.completeCalendar !== false;
  if (!events.length) return complete ? describeCalendarDay(events, day, label) : '这次没能读全日历。过会儿可以再查一次。';
  const summary = complete ? describeCalendarDay(events, day, label) : `这次只读到 ${events.length} 项日程。`;
  const lines = events.map((event, index) => formatBriefingEventLine(event, index + 1, day, { ...options, presentation: 'wechat' }));
  const warnings = findAgendaWarnings(events, { day }).map(formatAgendaWarning);
  return [[summary, ...lines].join('\n'), warnings.join('\n')].filter(Boolean).join('\n\n');
}

// 只在日历完整时概括节奏。缺少忙碌日程起止时，退回已核对的数量和开始时间。
export function describeCalendarDay(events: readonly FeishuCalendarEvent[], day: string, label: string): string {
  if (!events.length) return `${label}没有日程。`;
  if (events.length === 1 && dateMinute(events[0].start) !== undefined) return `${label}有一项全天安排。`;
  const starts = events.flatMap(event => {
    const start = readBriefingClock(event.start, day);
    return start?.day === day ? [start.clock] : [];
  });
  const first = starts.length === events.length ? starts.sort()[0] : undefined;
  const total = events.length === 1 ? `${label}只有一项安排` : `${label}有 ${events.length} 项安排`;
  const start = first ? (events.length === 1 ? `${first} 开始` : `最早 ${first} 开始`) : '';
  const rhythm = events.length > 1 ? workdayRhythm(events, day) : [];
  return [total, start, ...rhythm].filter(Boolean).join('，') + '。';
}

// 使用工作日时段内的实际占用。整块空档至少两小时，排得紧表示一小时以内的空档。
function workdayRhythm(events: readonly FeishuCalendarEvent[], date: string): string[] {
  const halves = [
    { label: '上午', startTime: '09:00', endTime: '12:00' },
    { label: '下午', startTime: '13:30', endTime: '18:00' },
  ];
  const gaps = halves.map(({ startTime, endTime }) => calendarFreeWindows(events, { date, startTime, endTime }));
  if (gaps.some(free => !free)) return [];
  const longest = gaps.map(free => free?.reduce<CalendarFreeWindow | undefined>(
    (best, gap) => !best || gap.durationMinutes > best.durationMinutes ? gap : best, undefined));
  const packed = longest.map(gap => (gap?.durationMinutes ?? 0) < 60);
  if (packed.every(Boolean)) return ['上午和下午都排得紧'];
  const description = halves.flatMap(({ label }, index) => {
    const gap = longest[index];
    if (packed[index]) return [`${label}排得紧`];
    return gap && gap.durationMinutes >= 120 ? [`${label} ${gap.startTime}–${gap.endTime} 空着`] : [];
  });
  return description.slice(0, packed.some(Boolean) ? 2 : 1);
}

const TRAVEL_GAP_MINUTES = 45;
export type AgendaWarning = {
  first: CalendarEventForReply;
  second: CalendarEventForReply;
} & ({ kind: 'overlap' | 'no_travel_gap' } | { kind: 'short_travel_gap'; minutes: number });

// 只提示与本轮实际新建、改期或换地点相关的行程，改备注和提醒不会重复提示。
export function formatWriteTravelWarnings(
  verified: readonly CalendarEventForReply[], writes: readonly ObservedWrite[],
): string[] {
  const actual = new Map(verified.map(event => [event.id, event]));
  const changed = new Set<string>();
  for (const write of writes) {
    if (!write.ok) continue;
    if (write.kind === 'delete' && write.eventId) {
      changed.delete(write.eventId);
      actual.delete(write.eventId);
      continue;
    }
    if (!write.event || write.event.id !== write.eventId) continue;
    actual.set(write.event.id, write.event);
    const fields = write.changedFields;
    if (write.kind === 'create' || fields?.start || fields?.end || fields?.location !== undefined)
      changed.add(write.event.id);
  }
  if (!changed.size) return [];
  const warnings = findAgendaWarnings([...actual.values()], { focusEventIds: changed, travelOnly: true });
  return [...new Set(warnings.map(formatAgendaWarning))];
}

// 只比较实际起止，少了结束时间就不推断冲突。写入回执可只看与新日程有关的风险。
export function findAgendaWarnings(
  events: readonly CalendarEventForReply[],
  { day, focusEventId, focusEventIds, travelOnly, limit = 2 }: {
    day?: string; focusEventId?: string; focusEventIds?: ReadonlySet<string>; travelOnly?: boolean; limit?: number;
  } = {},
): AgendaWarning[] {
  if (limit <= 0) return [];
  const range = day ? calendarDayInterval(day) : undefined;
  const entries = events.flatMap(event => {
    if (event.busy === false) return [];
    const timed = Boolean(readBriefingClock(event.start, day) && readBriefingClock(event.end, day));
    const busyAllDay = event.busy === true && dateMinute(event.start || '') !== undefined && dateMinute(event.end || '') !== undefined;
    const interval = timed || busyAllDay ? briefingInterval(event, day) : null;
    return interval ? [{ event, interval, timed }] : [];
  }).sort((left, right) => left.interval.startMinute - right.interval.startMinute);
  const relevant = (first: CalendarEventForReply, second: CalendarEventForReply) =>
    first.id !== second.id && (!focusEventId || first.id === focusEventId || second.id === focusEventId) &&
    (!focusEventIds || focusEventIds.has(first.id) || focusEventIds.has(second.id));
  const warnings: AgendaWarning[] = [];
  if (!travelOnly) {
    for (const [index, first] of entries.entries()) {
      for (let next = index + 1; next < entries.length; next += 1) {
        const second = entries[next];
        if (second.interval.startMinute >= first.interval.endMinute) break;
        if (!relevant(first.event, second.event)) continue;
        const overlap = { startMinute: second.interval.startMinute, endMinute: Math.min(first.interval.endMinute, second.interval.endMinute) };
        if (range && !calendarIntervalsOverlap(overlap, range)) continue;
        warnings.push({ kind: 'overlap', first: first.event, second: second.event });
        if (warnings.length >= limit) return warnings;
      }
    }
  }
  const timed = entries.filter(entry => entry.timed);
  for (let index = 1; index < timed.length; index += 1) {
    const first = timed[index - 1], second = timed[index], change = second.interval.startMinute;
    const gap = change - first.interval.endMinute;
    if (gap < 0 || gap >= TRAVEL_GAP_MINUTES || !relevant(first.event, second.event)) continue;
    if (range && (change < range.startMinute || change >= range.endMinute)) continue;
    const from = offlinePlace(first.event), to = offlinePlace(second.event);
    if (!from || !to || from.includes(to) || to.includes(from)) continue;
    warnings.push(gap === 0
      ? { kind: 'no_travel_gap', first: first.event, second: second.event }
      : { kind: 'short_travel_gap', first: first.event, second: second.event, minutes: Math.floor(gap) });
    if (warnings.length >= limit) return warnings;
  }
  return warnings;
}

// 两条风险各用一行，只说明日历中可核对的情况。
export function formatAgendaWarning(warning: AgendaWarning): string {
  const { kind, first, second } = warning;
  const titles = `“${singleLine(first.title)}”和“${singleLine(second.title)}”`;
  if (kind === 'short_travel_gap') {
    const gap = warning.minutes ? '只隔 ' + warning.minutes + ' 分钟' : '相隔不到 1 分钟';
    return titles + '在不同地点，中间' + gap + '，赶路可能偏紧。';
  }
  return kind === 'overlap' ? `${titles}的时间重叠。` : `${titles}在不同地点，中间没留赶路时间。`;
}

// 统一时刻格式，只读取日期及钟点，不从标题或备注推断。
function readBriefingClock(value: string | undefined, day?: string): { day: string; clock: string } | undefined {
  const start = /^(?:(\d{4}-\d{2}-\d{2})[ T])?((?:[01]\d|2[0-3]):[0-5]\d)(?::[0-5]\d)?$/u.exec(value || '');
  const date = start?.[1] || day;
  return start && date && dateMinute(date) !== undefined ? { day: date, clock: start[2] } : undefined;
}

// 区间计算需要两个实际端点，不使用排程模块的默认时长。
function briefingInterval(event: CalendarEventForReply, day?: string): CalendarTimeInterval | null {
  if (!event.start || !event.end) return null;
  return calendarEventInterval({ start: event.start.replace('T', ' '), end: event.end.replace('T', ' ') }, day);
}

// 日历字段可包含换行，微信日报把每项压成一行。
function singleLine(value: string): string { return value.replace(/\s+/gu, ' ').trim(); }

// 会议号只取有明确标签的元数据，避免把手机号、门牌或时间当成会议号。
function labeledMeetingNumber(value: string): string | undefined {
  return /(?:会议(?:号| ?ID)|\bmeeting id)[ \t]*[:：]?[ \t]*([0-9]{3}(?:[ -][0-9]{3,4}){1,3}|[0-9]{5,18})(?![0-9])/iu.exec(value)?.[1];
}

// 优先显示日历地点，确有会议号时补上，已在标题或地点里的编号不再重复。
function briefingPlace(event: CalendarEventForReply): string {
  const place = singleLine(event.location || '');
  const meetingId = labeledMeetingNumber(event.notes || '');
  const visible = place && !singleLine(event.title).includes(place) ? place : '';
  if (!meetingId) return visible;
  const digits = meetingId.replace(/\D/gu, '');
  if ([place, event.title].some(value => value.replace(/\D/gu, '').includes(digits))) return visible;
  return [visible, `会议号 ${meetingId}`].filter(Boolean).join(' · ');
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

// 明确的单日日期和起止同日的查询使用同一份日程清单。
export function singleCalendarDate(query: Parameters<typeof formatCalendarQueryLabel>[0]): string | undefined {
  return query.date || (query.range && query.range.startDate === query.range.endDate ? query.range.startDate : undefined);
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
