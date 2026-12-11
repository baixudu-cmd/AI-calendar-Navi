// 飞书字段映射集中在这里，避免业务层直接拼飞书字段。

import type { EventDraft, RecurrenceRuleDraft } from "../../contract/index.js";
import { encodeRecurrenceRule } from "../../contract/recurrence.js";
import type { FeishuCreatePayload, FeishuUpdatePayload, ListEventsInput } from "./types.js";
import { DEFAULT_EVENT_DURATION_MINUTES } from "../time-interval.js";
import { instant } from "../zoned-time.js";

const DEFAULT_TIMEZONE = "Asia/Shanghai";
const CHINA_TIMEZONE_OFFSET = "+08:00";
const DEFAULT_CREATE_REMINDER_MINUTES = 45;

// 把本地日程草稿转成飞书创建事件 payload。
export function mapCreateEventPayload(event: EventDraft, timezone = DEFAULT_TIMEZONE): FeishuCreatePayload {
  const startTimestamp = toSecondTimestamp(event.date, event.startTime, timezone);
  const endTimestamp = event.endTime ? toSecondTimestamp(event.endDate || event.date, event.endTime, timezone) : addOneHourTimestamp(startTimestamp);

  return {
    summary: event.title,
    start_time: { timestamp: startTimestamp, timezone },
    end_time: { timestamp: endTimestamp, timezone },
    ...(event.location ? { location: { name: event.location } } : {}),
    ...(event.notes ? { description: event.notes } : {}),
    ...(event.recurrence ? { recurrence: mapRecurrenceRule(event.recurrence, timezone, event.date) } : {}),
    ...mapEventReminder(event, DEFAULT_CREATE_REMINDER_MINUTES),
  };
}

// 把内部重复规则转成飞书 recurrence RRULE；语义由模型决定，本地只做确定性格式映射。
export function mapRecurrenceRule(rule: RecurrenceRuleDraft, timezone = DEFAULT_TIMEZONE, startDate?: string): string {
  return encodeRecurrenceRule(rule, { timezone, startDate, explicitInterval: true });
}

// 把本地查询条件转成飞书查询参数。
export function mapListEventsQuery(input: ListEventsInput): Record<string, string> {
  if (input.range) {
    return {
      start_time: toSecondTimestamp(input.range.startDate, "00:00"),
      end_time: toSecondTimestamp(input.range.endDate, "23:59:59"),
    };
  }

  if (input.date) {
    return {
      start_time: toSecondTimestamp(input.date, "00:00"),
      end_time: toSecondTimestamp(input.date, "23:59:59"),
    };
  }

  return {};
}

// 把本地修改 patch 转成飞书修改事件 payload。
export function mapUpdateEventPayload(patch: Partial<EventDraft>, timezone = DEFAULT_TIMEZONE): FeishuUpdatePayload {
  return {
    ...(patch.title ? { summary: patch.title } : {}),
    ...(patch.date && patch.startTime ? { start_time: { timestamp: toSecondTimestamp(patch.date, patch.startTime), timezone } } : {}),
    ...(patch.date && patch.endTime ? { end_time: { timestamp: toSecondTimestamp(patch.endDate || patch.date, patch.endTime), timezone } } : {}),
    ...(patch.location !== undefined ? { location: { name: patch.location } } : {}),
    ...(patch.notes !== undefined ? { description: patch.notes } : {}),
    ...mapEventReminder(patch),
  };
}

function mapEventReminder(event: Partial<EventDraft>, defaultMinute?: number): { reminders?: Array<{ minutes: number }> } {
  const atStart = event.reminderAtStart === true;
  const configured = event.reminderMinutes ?? (atStart ? undefined : defaultMinute);
  if (configured === undefined && !atStart) return {};
  const raw = Array.isArray(configured) ? configured : configured === undefined ? [] : [configured];
  const minutes = [...new Set(raw.filter(item => Number.isInteger(item) && item > 0))].sort((a, b) => b - a).slice(0, 3);
  if (atStart) minutes.push(0);
  return { reminders: minutes.map(minute => ({ minutes: minute })) };
}

// 把本地日期和时间转换为飞书需要的秒级 timestamp 字符串。
function toSecondTimestamp(date: string, time: string, timezone = DEFAULT_TIMEZONE): string {
  const normalizedTime = time.length === 5 ? `${time}:00` : time;
  const timestamp = timezone === DEFAULT_TIMEZONE
    ? Date.parse(`${date}T${normalizedTime}${CHINA_TIMEZONE_OFFSET}`)
    : instant(`${date} ${normalizedTime}`, timezone);
  return String(Math.floor(timestamp / 1000));
}

// 简单处理 HH:mm 的默认结束时间；无效格式保持原值，避免误改用户输入。
function addOneHourTimestamp(timestamp: string): string {
  return String(Number(timestamp) + DEFAULT_EVENT_DURATION_MINUTES * 60);
}
