// 在明确的 IANA 时区中转换日历时间，避免服务器本机时区影响结果。
import { CalendarError } from './http.mjs';

// 查找和写入共用分钟精度。只消去零秒，拒绝截断真实秒数和时区偏移。
export function minuteClock(value) {
  if (typeof value !== 'string') return;
  return /^((?:[01]\d|2[0-3]):[0-5]\d)(?::00)?$/u.exec(value)?.[1];
}

// 读取某个时间点在指定时区的年月日与时分秒。
export function zonedParts(timestamp, timezone) {
  try { return Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(timestamp)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)])); }
  catch { throw new CalendarError('日历时区或日期无效。', 'INVALID_TIME'); }
}

// 将本地墙上时间转换为 UTC；夏令时不存在的时间或歧义时间要求用户明确偏移。
export function instant(value, timezone = 'UTC') {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) { const result = Date.parse(text); if (Number.isFinite(result)) return result; }
  const m = text.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2})(?:\.\d+)?)?)?$/);
  if (!m) throw new CalendarError('日期需要使用 ISO 时间或 YYYY-MM-DD HH:mm 格式。', 'INVALID_TIME');
  const nums = m.slice(1).map(v => Number(v || 0)), [year,month,day,hour,minute,second] = nums;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const valid = new Date(wall); if (valid.getUTCFullYear() !== year || valid.getUTCMonth() + 1 !== month || valid.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) throw new CalendarError('日历日期或时间无效。', 'INVALID_TIME');
  const offsets = new Set([-36,-12,0,12,36].map(hours => { const t = wall + hours * 3600000, p = zonedParts(t, timezone); return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second) - t; }));
  const matches = [...offsets].map(offset => wall - offset).filter(t => { const p = zonedParts(t, timezone); return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute && p.second === second; });
  if (matches.length !== 1) throw new CalendarError(matches.length ? '这段时间因夏令时出现两次，请提供含时区偏移的 ISO 时间。' : '这段时间因夏令时不存在，请调整时间。', 'AMBIGUOUS_TIME');
  return matches[0];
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
