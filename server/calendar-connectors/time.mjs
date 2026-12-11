// 在明确的 IANA 时区中转换日历时间，避免服务器本机时区影响结果。
import { CalendarError } from './http.mjs';
import { CalendarTimeError, instant as toInstant, localTime as toLocalTime, zonedParts as readParts } from '../next/legacy/calendar/zoned-time.js';
export { minuteClock } from '../next/legacy/calendar/zoned-time.js';

// 将通用时间异常转换成连接器已有的错误类型，保留其他异常。
function convert(operation, ...args) {
  try {
    return operation(...args);
  } catch (error) {
    if (error instanceof CalendarTimeError) {
      throw new CalendarError(error.message, error.code);
    }
    throw error;
  }
}

// 读取某个时间点在指定时区的年月日与时分秒。
export function zonedParts(timestamp, timezone) {
  return convert(readParts, timestamp, timezone);
}

// 将本地墙上时间转换为 UTC；夏令时不存在的时间或歧义时间要求用户明确偏移。
export function instant(value, timezone = 'UTC') {
  return convert(toInstant, value, timezone);
}

// 使用共享实现对齐日历接口和决策层显示的本地时刻。
export function localTime(value, timezone) {
  return convert(toLocalTime, value, timezone);
}

// 检查时间区间并返回严格递增的 UTC 时间点。
export function eventTimes(event) { const timezone = event.timezone || 'UTC'; const start = instant(event.start, timezone), end = instant(event.end, timezone); if (end <= start) throw new CalendarError('日程结束时间必须晚于开始时间。', 'INVALID_TIME'); return { start, end, timezone }; }

// 为对话提供同一时区的起止与实际时长，避免模型把 UTC 和偏移两种写法当成缺失信息。
export function describeEventTime(event, fallbackTimezone) {
  const timezone = event.timezone || fallbackTimezone;
  if (typeof timezone !== 'string' || !timezone) throw new CalendarError('缺少已确认的日历时区。', 'INVALID_TIME');
  const { start, end } = eventTimes({ ...event, timezone });
  const local = timestamp => {
    const p = zonedParts(timestamp, timezone), pad = value => String(value).padStart(2, '0');
    return `${String(p.year).padStart(4, '0')}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}${p.second ? `:${pad(p.second)}` : ''}`;
  };
  return { durationMinutes: (end - start) / 60000, localStart: local(start), localEnd: local(end), timezone };
}

// 将日期范围转换成明确 UTC 边界；endDate 采用排他结束日期。
export function rangeTimes({ startDate, endDate, timezone = 'UTC' }) { return eventTimes({ start: startDate, end: endDate, timezone }); }
