// 结构化重复合同与 iCalendar 写入格式，由模型校验、状态、提醒和日历连接器共用。
import { instant } from '../calendar/zoned-time.js';

export const RECURRENCE_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'] as const;
export const RECURRENCE_WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
export type RecurrenceWeekday = (typeof RECURRENCE_WEEKDAYS)[number];

type RecurrenceBounds = { interval?: number; count?: number; until?: string };
export type RecurrenceRuleDraft = RecurrenceBounds & (
  | { frequency: 'daily' | 'monthly' | 'yearly' }
  | { frequency: 'weekly'; byWeekday: RecurrenceWeekday[] }
);

const commonKeys = new Set(['frequency', 'interval', 'count', 'until']);
const weekdayNames: Record<RecurrenceWeekday, string> = { MO: '一', TU: '二', WE: '三', TH: '四', FR: '五', SA: '六', SU: '日' };

// 截止日期必须实际存在；日期解析自动修正出来的日期也视为无效。
function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

// 次数与截至日期二选一。月度和年度的具体日期继承首场，拒绝未知条件以免悄悄丢掉限制。
export function normalizeRecurrenceRule(value: unknown, startDate?: string): RecurrenceRuleDraft | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { frequency, interval, count, until, byWeekday } = value as Record<string, unknown>;
  if (Object.keys(value).some(key => !commonKeys.has(key) && !(key === 'byWeekday' && frequency === 'weekly'))) return null;
  if (interval !== undefined && !(Number.isSafeInteger(interval) && Number(interval) > 0)) return null;
  if (count !== undefined && !(Number.isSafeInteger(count) && Number(count) > 0)) return null;
  if (until !== undefined && (!isCalendarDate(until) || count !== undefined || startDate && until < startDate)) return null;
  const bounds: RecurrenceBounds = {
    ...(typeof interval === 'number' ? { interval } : {}),
    ...(typeof count === 'number' ? { count } : {}),
    ...(typeof until === 'string' ? { until } : {}),
  };
  if (frequency === 'daily' || frequency === 'monthly' || frequency === 'yearly') return { frequency, ...bounds };
  if (frequency !== 'weekly' || !Array.isArray(byWeekday) || !byWeekday.length ||
      !byWeekday.every(day => RECURRENCE_WEEKDAYS.includes(day))) return null;
  return { frequency, ...bounds, byWeekday: [...new Set<RecurrenceWeekday>(byWeekday)] };
}

// 定时事项的本地截止日包含全天，转换成 RFC 5545 要求的 UTC 截止值。
export function encodeRecurrenceRule(
  value: RecurrenceRuleDraft,
  { timezone, startDate, explicitInterval = false }: { timezone: string; startDate?: string; explicitInterval?: boolean },
): string {
  const rule = normalizeRecurrenceRule(value, startDate);
  if (!rule) throw new Error('重复条件无效，请核对频率、间隔和结束日期。');
  const fields = ['FREQ=' + rule.frequency.toUpperCase()];
  if (rule.interval !== undefined || explicitInterval) fields.push('INTERVAL=' + (rule.interval ?? 1));
  if (rule.frequency === 'weekly') fields.push('BYDAY=' + rule.byWeekday.join(','));
  if (rule.count !== undefined) fields.push('COUNT=' + rule.count);
  if (rule.until) {
    const lastSecond = new Date(instant(rule.until + ' 23:59:59', timezone)).toISOString();
    fields.push('UNTIL=' + lastSecond.replaceAll('-', '').replaceAll(':', '').replace('.000Z', 'Z'));
  }
  return fields.join(';');
}

// 供应商可调整字段顺序或省略默认间隔，但缺少用户指定的条件不能算确认。
export function confirmsRecurrenceRule(
  actual: string | undefined, rule: RecurrenceRuleDraft, timezone = 'Asia/Shanghai', startDate?: string,
): boolean {
  if (!actual) return false;
  try {
    return canonicalRule(actual) === canonicalRule(encodeRecurrenceRule(rule, { timezone, startDate, explicitInterval: true }));
  } catch {
    return false;
  }
}

// 整理供应商回执中顺序可变的部分，不丢掉额外规则或改变其含义。
function canonicalRule(rule: string): string {
  const fields = rule.replace(/^RRULE:/i, '').toUpperCase().split(';').filter(Boolean);
  if (!fields.some(field => field.startsWith('INTERVAL='))) fields.push('INTERVAL=1');
  return fields.map(field => field.startsWith('BYDAY=') ? 'BYDAY=' + field.slice(6).split(',').sort().join(',') : field).sort().join(';');
}

// 回显实际频率和间隔，减少多个位置的文案与规则分叉。
export function recurrenceCadence(rule: RecurrenceRuleDraft): string {
  const interval = rule.interval ?? 1;
  if (rule.frequency === 'weekly') {
    const weekdays = rule.byWeekday.map(day => '周' + weekdayNames[day]).join('、');
    return (interval === 1 ? '每' : `每${interval}周的`) + weekdays;
  }
  const unit = { daily: '天', monthly: '月', yearly: '年' }[rule.frequency];
  if (interval === 1) return '每' + unit;
  return `每${interval}${rule.frequency === 'monthly' ? '个' : ''}${unit}`;
}
