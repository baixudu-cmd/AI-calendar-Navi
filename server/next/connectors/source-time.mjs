// 合并查询使用会话时区；连接器仍按各自日历时区解释浮动时间和写入字段。
import { instant, rangeTimes } from '../../calendar-connectors/time.mjs';
import { ConnectorError, requireEvent } from './contracts.mjs';
import { exclusiveDate, localTime } from './events.mjs';
import { applyPatch } from './mutations.mjs';

const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const dayMs = 86_400_000;
const timeFields = ['date', 'startTime', 'endDate', 'endTime'];

// 查询绝对时间对应的来源日期，并保留全天事件按日期归属的语义。
export function sourceQueries(parsed, window, sourceTimezone) {
  const sourceDate = time => localTime(new Date(time).toISOString(), sourceTimezone).slice(0, 10);
  const first = [parsed.startDate, sourceDate(window.start)].sort()[0];
  const last = [parsed.endDate, sourceDate(window.end - 1)].sort()[1];
  // 一年边界的额外日期独立读取，防止来源拒绝原本可查的范围。
  const maxEnd = new Date(Date.parse(first) + 364 * dayMs).toISOString().slice(0, 10);
  const ranges = last <= maxEnd ? [[first, last]] : [[first, maxEnd], [exclusiveDate(maxEnd), last]];
  return ranges.map(([startDate, endDate]) => ({
    startDate, endDate: exclusiveDate(endDate),
    query: startDate === endDate ? { date: startDate } : { range: { startDate, endDate } },
  }));
}

// 浮动事件先解析成绝对时间；全天仍保留来源返回的日期。
export function displaySourceEvent(event, sourceTimezone) {
  requireEvent(event);
  if (dateOnly.test(event.start)) return event;
  const timezone = event.timezone || sourceTimezone;
  const point = value => new Date(instant(value, timezone)).toISOString();
  return { ...event, start: point(event.start), ...(event.end === undefined ? {} : { end: point(event.end) }) };
}

// 筛掉扩展查询额外带回的事件，按共同窗的排他上界判断重叠。
export function overlapsCalendarWindow(event, parsed, window) {
  const allDay = dateOnly.test(event.start);
  const start = Date.parse(event.start);
  const end = event.end === undefined ? start + (allDay ? dayMs : 3_600_000) : Date.parse(event.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || allDay && event.end !== undefined && !dateOnly.test(event.end)) {
    throw new ConnectorError('INVALID_RESPONSE', '日程的起止时间无效。');
  }
  return allDay
    ? start < Date.parse(exclusiveDate(parsed.endDate)) && Date.parse(parsed.startDate) < end
    : start < window.end && window.start < end;
}

// 以用户见到的时区计算改期，再换算为目标连接器能写入的本地时间。
export function sourcePatch(patch, current, sourceTimezone, viewTimezone) {
  if (sourceTimezone === viewTimezone || !timeFields.some(field => patch[field] !== undefined) || dateOnly.test(current?.start)) return patch;
  const displayed = displaySourceEvent(current, sourceTimezone);
  const { event } = applyPatch(displayed, patch, viewTimezone);
  const point = value => {
    const time = instant(value, viewTimezone);
    const wall = localTime(new Date(time).toISOString(), sourceTimezone);
    if (wall.length !== 16 || instant(wall, sourceTimezone) !== time) {
      throw new ConnectorError('INVALID_TIME', '这次改期在该日历的时区内无法精确写入。');
    }
    return [wall.slice(0, 10), wall.slice(11)];
  };
  const [date, startTime] = point(event.start), [endDate, endTime] = point(event.end);
  return { ...patch, date, startTime, endDate, endTime };
}

// 旧日历查询包含结束当日，共同窗以次日零点结束。
export function calendarWindow(parsed, timezone) {
  return rangeTimes({ startDate: parsed.startDate, endDate: exclusiveDate(parsed.endDate), timezone });
}
