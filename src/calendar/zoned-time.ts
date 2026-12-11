// 提供独立入口与服务端共用的日历时区换算和钟点校验。
type CalendarTimeErrorCode = 'INVALID_TIME' | 'AMBIGUOUS_TIME';
type ZonedParts = Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', number>;

export class CalendarTimeError extends Error {
  // 错误代码区分无效输入与需要用户消除的夏令时歧义。
  constructor(message: string, readonly code: CalendarTimeErrorCode) {
    super(message);
    this.name = 'CalendarTimeError';
  }
}

// 接受分钟值和末尾零秒，保留原输入的时间精度。
export function minuteClock(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return /^((?:[01]\d|2[0-3]):[0-5]\d)(?::00)?$/u.exec(value)?.[1];
}

// 读取指定时区内的年月日和时分秒。
export function zonedParts(timestamp: number, timezone: string): ZonedParts {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts: Partial<ZonedParts> = {};
    for (const { type, value } of formatter.formatToParts(new Date(timestamp))) {
      if (type === 'year' || type === 'month' || type === 'day' ||
          type === 'hour' || type === 'minute' || type === 'second') {
        parts[type] = Number(value);
      }
    }
    const { year, month, day, hour, minute, second } = parts;
    if (year === undefined || month === undefined || day === undefined ||
        hour === undefined || minute === undefined || second === undefined) {
      throw new Error('缺少本地时间字段');
    }
    return { year, month, day, hour, minute, second };
  } catch {
    throw new CalendarTimeError('日历时区或日期无效。', 'INVALID_TIME');
  }
}

// 将时区内的日历时间转换成 UTC，并检测夏令时产生的重复或缺失时刻。
export function instant(value: unknown, timezone = 'UTC'): number {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const result = Date.parse(text);
    if (Number.isFinite(result)) return result;
  }
  const match = /^(\d{4})-?(\d{2})-?(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2})(?:\.\d+)?)?)?$/.exec(text);
  if (!match) {
    throw new CalendarTimeError('日期需要使用 ISO 时间或 YYYY-MM-DD HH:mm 格式。', 'INVALID_TIME');
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map(part => Number(part || 0));
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const validated = new Date(wall);
  if (validated.getUTCFullYear() !== year || validated.getUTCMonth() + 1 !== month ||
      validated.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    throw new CalendarTimeError('日历日期或时间无效。', 'INVALID_TIME');
  }

  // 从目标时刻两侧获取偏移，再检查每种偏移能否还原原来的时刻。
  const offsets = new Set([-36, -12, 0, 12, 36].map(hours => {
    const timestamp = wall + hours * 3600000;
    const parts = zonedParts(timestamp, timezone);
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - timestamp;
  }));
  const matches = [...offsets].map(offset => wall - offset).filter(timestamp => {
    const parts = zonedParts(timestamp, timezone);
    return parts.year === year && parts.month === month && parts.day === day &&
      parts.hour === hour && parts.minute === minute && parts.second === second;
  });
  if (matches.length !== 1) {
    const message = matches.length
      ? '这段时间因夏令时出现两次，请提供含时区偏移的 ISO 时间。'
      : '这段时间因夏令时不存在，请调整时间。';
    throw new CalendarTimeError(message, 'AMBIGUOUS_TIME');
  }
  return matches[0];
}

// 日历连接器和决策层用同一种形式读取事件时间，全天事件保留日期。
export function localTime(value: string, timezone: string): string {
  const timestamp = instant(value, timezone);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const { year, month, day, hour, minute, second } = zonedParts(timestamp, timezone);
  const pad = (field: number) => String(field).padStart(2, '0');
  const date = [year, pad(month), pad(day)].join('-');
  const time = [hour, minute, ...(second ? [second] : [])].map(pad).join(':');
  return date + ' ' + time;
}
