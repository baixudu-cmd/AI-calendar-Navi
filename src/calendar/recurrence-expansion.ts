// 把结构化重复草稿展开为与日期窗口重叠的单次实例，供冲突检查和提醒接线复用。
import type { EventDraft } from "../contract/index.js";
import { normalizeRecurrenceRule, RECURRENCE_WEEKDAYS, type RecurrenceRuleDraft } from "../contract/recurrence.js";
import { DEFAULT_EVENT_DURATION_MINUTES } from "./time-interval.js";

const DAY_MILLISECONDS = 86_400_000;
const DAY_SECONDS = 86_400;
const DEFAULT_MAX_OCCURRENCES = 1000;

type Window = { startDate: string; endDate: string };
type Options = { maxOccurrences?: number };
type Prepared = { anchor: number; startSecond: number; duration: number; lower: number; upper: number; windowStart: number; windowEnd: number; max: number };

// 窗口首尾日期均包含；跨日实例即使在窗口之前开始，只要仍占用窗口就返回。
export function expandRecurringDraft(event: EventDraft & { recurrence: RecurrenceRuleDraft }, window: Window, options: Options = {}): EventDraft[] {
  if (!event || typeof event !== "object" || typeof event.title !== "string" || !event.title.trim()) throw new Error("重复日程需要明确的标题和草稿。");
  const rule = normalizeRecurrenceRule(event.recurrence, event.date);
  if (!rule) throw new Error("重复规则无效，请核对频率、间隔和结束条件。");
  const prepared = prepare(event, window, options);
  if (rule.until) prepared.upper = Math.min(prepared.upper, dayNumber(rule.until, "重复截止日期"));
  const result: EventDraft[] = [];
  const interval = rule.interval ?? 1;
  const count = rule.count ?? Number.MAX_SAFE_INTEGER;
  if (rule.frequency === "daily") {
    // 直接跳到可能与窗口重叠的位置，不从多年以前逐日遍历。
    const firstIndex = Math.max(0, Math.ceil((prepared.lower - prepared.anchor) / interval));
    const lastIndex = Math.min(count - 1, Math.floor((prepared.upper - prepared.anchor) / interval));
    for (let index = firstIndex; index <= lastIndex; index++) appendInstance(result, event, prepared.anchor + index * interval, prepared);
    return result;
  }

  if (rule.frequency !== "weekly") {
    appendMonthOrYearInstances(result, event, prepared, rule.frequency, interval, rule.count);
    return result;
  }

  const anchorWeekday = (new Date(prepared.anchor * DAY_MILLISECONDS).getUTCDay() + 6) % 7;
  const weekdays = rule.byWeekday.map(day => RECURRENCE_WEEKDAYS.indexOf(day)).sort((a, b) => a - b);
  // RFC 5545 对起始日不匹配规则的序列没有定义；本地不能擅自生成另一套系列。
  if (!weekdays.includes(anchorWeekday)) throw new Error("重复日程起始日期不符合指定星期，请先核对起始日与每周规则。");
  const weekStart = prepared.anchor - anchorWeekday;
  const firstWeek = weekdays.filter(day => day >= anchorWeekday);
  if (!Number.isSafeInteger(interval * 7)) throw new Error("每周重复间隔过大，超出可计算范围。");
  const period = interval * 7;
  const firstCycle = Math.max(0, Math.ceil((prepared.lower - weekStart - weekdays[weekdays.length - 1]) / period));
  const lastCycle = Math.floor((prepared.upper - weekStart) / period);
  for (let cycle = firstCycle; cycle <= lastCycle; cycle++) {
    const days = cycle === 0 ? firstWeek : weekdays;
    for (const [index, weekday] of days.entries()) {
      const position = cycle === 0 ? index + 1 : firstWeek.length + (cycle - 1) * weekdays.length + index + 1;
      if (position > count) return result;
      appendInstance(result, event, weekStart + cycle * period + weekday, prepared);
    }
  }
  return result;
}

// 月度和年度按原始月日检查，略过无效日期，且无效日期不占次数。
function appendMonthOrYearInstances(
  result: EventDraft[], event: EventDraft, prepared: Prepared, frequency: "monthly" | "yearly", interval: number, count?: number,
): void {
  if (prepared.upper < prepared.lower) return;
  const base = new Date(prepared.anchor * DAY_MILLISECONDS);
  const anchoredDay = base.getUTCDate();
  const offsetAt = (day: number) => {
    const target = new Date(day * DAY_MILLISECONDS);
    const years = target.getUTCFullYear() - base.getUTCFullYear();
    return frequency === "yearly" ? years : years * 12 + target.getUTCMonth() - base.getUTCMonth();
  };
  const first = count === undefined ? Math.floor(offsetAt(prepared.lower) / interval) : 0;
  const last = Math.floor(offsetAt(prepared.upper) / interval);
  const candidate = new Date(0);
  let occurrences = 0;
  for (let index = first; index <= last; index++) {
    const offset = index * interval;
    const months = base.getUTCMonth() + (frequency === "monthly" ? offset : 0);
    const year = base.getUTCFullYear() + (frequency === "yearly" ? offset : Math.floor(months / 12));
    const month = months % 12;
    candidate.setUTCFullYear(year, month, anchoredDay);
    if (candidate.getUTCMonth() !== month) continue;
    occurrences++;
    appendInstance(result, event, candidate.getTime() / DAY_MILLISECONDS, prepared);
    if (occurrences === count) break;
  }
}

// 校验本地日历日期和时长，并计算可能重叠窗口的最早实例开始日。
function prepare(event: EventDraft, window: Window, options: Options): Prepared {
  if (!window || typeof window !== "object") throw new Error("重复展开需要明确的起止日期窗口。");
  const anchor = dayNumber(event.date, "起始日期");
  const firstDay = dayNumber(window.startDate, "窗口开始日期"), upper = dayNumber(window.endDate, "窗口结束日期");
  if (upper < firstDay) throw new Error("重复展开窗口的结束日期不能早于开始日期。");
  const startSecond = clockSeconds(event.startTime, "开始时间");
  if (event.endDate !== undefined && event.endTime === undefined) throw new Error("提供跨日结束日期时还需要明确结束时间。");
  const duration = event.endTime !== undefined
    ? (dayNumber(event.endDate ?? event.date, "结束日期") - anchor) * DAY_SECONDS + clockSeconds(event.endTime, "结束时间") - startSecond
    : DEFAULT_EVENT_DURATION_MINUTES * 60;
  if (duration <= 0) throw new Error("重复日程结束时间必须晚于开始时间；跨日安排请提供实际结束日期。");
  const max = options?.maxOccurrences ?? DEFAULT_MAX_OCCURRENCES;
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("maxOccurrences 必须是正整数。");
  const windowStart = firstDay * DAY_SECONDS, windowEnd = (upper + 1) * DAY_SECONDS;
  const lower = Math.max(anchor, Math.floor((windowStart - startSecond - duration) / DAY_SECONDS) + 1);
  return { anchor, startSecond, duration, lower, upper, windowStart, windowEnd, max };
}

// 只有真正重叠的实例才占用容量；超限整次报错，不返回残缺的前缀结果。
function appendInstance(result: EventDraft[], event: EventDraft, day: number, prepared: Prepared): void {
  if (day < prepared.lower || day > prepared.upper) return;
  const start = day * DAY_SECONDS + prepared.startSecond, end = start + prepared.duration;
  if (start >= prepared.windowEnd || end <= prepared.windowStart) return;
  if (result.length >= prepared.max) throw new Error(`重复实例超过返回上限 ${prepared.max}，请缩小窗口或明确提高 maxOccurrences。`);
  const { recurrence: _rule, ...base } = event;
  void _rule;
  const endDay = Math.floor(end / DAY_SECONDS);
  result.push({ ...structuredClone(base), date: dateAt(day), endDate: dateAt(endDay), endTime: event.endTime ?? clockAt(end - endDay * DAY_SECONDS, event.startTime.length === 8) });
}

// 使用 UTC 数值表示本地日历刻度，特别处理 JavaScript 对公元1–99年的默认偏移。
function dayNumber(value: string, label: string): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${label}需要 YYYY-MM-DD 格式。`);
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (year < 1 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new Error(`${label}不是有效日期。`);
  return date.getTime() / DAY_MILLISECONDS;
}

// 只解析确定的时刻，不推断自然语言或使用运行机器的本地时区。
function clockSeconds(value: string, label: string): number {
  const match = typeof value === "string" ? /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value) : null;
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59 || Number(match[3] ?? 0) > 59) throw new Error(`${label}需要有效的 HH:mm 或 HH:mm:ss 时刻。`);
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] ?? 0);
}

// 日期超出既有四位年合同就明确报错，不能裁掉跨日结束信息。
function dateAt(day: number): string {
  const iso = new Date(day * DAY_MILLISECONDS).toISOString();
  if (!/^\d{4}-/.test(iso) || iso.startsWith("0000-")) throw new Error("重复实例超出支持的公元1年至9999年日期范围。");
  return iso.slice(0, 10);
}

// 给默认时长补齐结束时刻，保留开始时刻中的秒精度。
function clockAt(second: number, includeSeconds: boolean): string {
  const hour = Math.floor(second / 3600), minute = Math.floor(second % 3600 / 60), remainder = second % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}${includeSeconds ? `:${String(remainder).padStart(2, "0")}` : ""}`;
}
