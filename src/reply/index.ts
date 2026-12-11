// 回执层：只根据动作合同和工具执行结果生成用户可见短回复。

import {formatClarification} from "./clarification.js";
import {CALENDAR_CAPABILITIES} from "../config/calendar-capabilities.js";
import type { CalendarExecutionResult } from "../calendar/action-executor.js";
import { hasCompleteCalendarList } from "../calendar/read-completeness.js";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import type { CalendarAction } from "../contract/index.js";
import { confirmsRecurrenceRule, recurrenceCadence } from "../contract/recurrence.js";
import { businessQuestionForMissing, SCOPE_DECLINE_REPLY, type BusinessQuestionContext } from "../business-scope/index.js";
import { formatCalendarDateLabel, formatCalendarEventDetail, formatCalendarEventLine, formatCalendarQueryLabel, formatWechatDayAgenda, singleCalendarDate, type CalendarEventForReply, type CalendarEventFormatOptions } from "./event-format.js";

// 下一步只建议读取日历，避免把一次未确认的提交再执行一遍。
export const WECHAT_CHECK_CALENDAR_REPLY = '我还没确认上次的操作结果。发“查一下”加日程名称和日期，我先查日历。';
export const WECHAT_EXPIRED_PLAN_REPLY = '这份方案已经过期了。发“重新找个时间”，我再查一遍空档。';

export type ActionReplyOptions = CalendarEventFormatOptions & { contextual?: boolean; clarification?: BusinessQuestionContext };

// 根据动作和工具结果生成回执；不能从用户原文猜测是否成功。
export function buildActionReply(action: CalendarAction, result?: CalendarExecutionResult, options: ActionReplyOptions = {}): string {
  if (action.type === "scope_decline") return SCOPE_DECLINE_REPLY;
  if (action.type === "clarify") return options.presentation === 'wechat'||action.responseMode||action.createDraft?.preferredWindow||action.missing.includes("confirmed")?formatClarification(action,options):businessQuestionForMissing(action.missing, options.contextual ? { ...action.createDraft, ...options, ...options.clarification } : undefined);
  if (!result) return options.presentation === "wechat" ? "这次还没写入日历。" : "没有执行日历工具。";
  if (!result.ok) {
    if ("partialData" in result) {
      const completed = result.partialData.length > 0 ? formatCreatedEventList(result.partialData, options) + "\n\n" : "";
      const skipped = result.unexecutedItems.length > 0 ? `\n尚未提交：${result.unexecutedItems.map((item) => item.event.title).join("、")}。` : "";
      if (options.presentation === 'wechat') {
        const title = result.failedItem.event.title;
        const message = result.code === 'network_error' || result.code === 'invalid_response'
          ? '我还没确认“' + title + '”有没有记进去。发“查一下' + title + '”，我先查日历。'
          : '“' + title + '”没能记进去。' + result.message;
        return completed + message + skipped;
      }
      return `${completed}第 ${result.failedItem.itemNumber} 项“${result.failedItem.event.title}”未获成功确认：${result.message}${skipped}\n请先查询核对失败项，不要重复提交整批日程。`;
    }
    return options.presentation === "wechat" ? result.message : `没有成功：${result.message}`;
  }

  if (Array.isArray(result.data)) {
    if (action.type === "create_events") return formatCreatedEventList(result.data, options);
    const day = action.type === 'list_events' && singleCalendarDate(action);
    if (options.presentation === 'wechat' && day) {
      const label = formatCalendarQueryLabel({ date: day }, { ...options, natural: true });
      return formatWechatDayAgenda(result.data, day, label, { ...options, completeCalendar: hasCompleteCalendarList(result) });
    }
    return formatEventList(result.data, action.type === "list_events" ? action.date : undefined, options, action.type === "list_events" ? action.range : undefined);
  }

  if (action.type === "create_event") return formatVerifiedCalendarReceipt("create", result.data, options);
  if (action.type === "create_recurring_event" && options.presentation === 'wechat') {
    const receipt = formatVerifiedCalendarReceipt('create', result.data, options);
    const rule = action.event.recurrence;
    if (!confirmsRecurrenceRule(result.data.recurrence, rule, options.timezone, action.event.date)) {
      return receipt + ' 日历还没确认重复设置。';
    }
    const end = rule.count ? `，共${rule.count}次` : rule.until ? `，截至${rule.until}` : '';
    return receipt + ` ${recurrenceCadence(rule)}重复${end}。` + recurrenceDateNote(rule.frequency, action.event.date);
  }
  if (action.type === "create_recurring_event") return `已新增重复日程：\n${formatCalendarEventDetail(result.data)}\n已核对首次日期起${CALENDAR_CAPABILITIES.recurringConflictDays}天内的冲突；重复提醒按未来${CALENDAR_CAPABILITIES.recurringReminderDays}天滚动续接，不补发已经过期的提醒。`;
  if (action.type === "update_event") return formatVerifiedCalendarReceipt("update", result.data, options);
  return `已处理：${result.data.title}`;
}

// 月份没有同一天或碰上非闰年时，日历会跳过那次重复。
function recurrenceDateNote(frequency: string, date: string): string {
  if (frequency === 'monthly' && Number(date.slice(8)) >= 29) return ' 碰到没有这一天的月份，会跳过那一次。';
  if (frequency === 'yearly' && date.slice(5) === '02-29') return ' 非闰年会跳过这一天。';
  return '';
}

// 回执只展示日历返回的日期、时间和标题，微信用短句确认。
export function formatVerifiedCalendarReceipt(kind: 'create' | 'update', event: CalendarEventForReply, options: CalendarEventFormatOptions = {}): string {
  if (options.presentation !== 'wechat') {
    const verb = kind === 'create' ? '已新增日程' : '已修改日程';
    return verb + '：\n' + formatCalendarEventDetail(event, kind === 'create' ? options : {});
  }
  const detail = formatCalendarEventDetail(event, { ...options, natural: true });
  return (kind === 'create' ? '记下了，' : '改好了，') + detail + '。';
}

// 把批量创建结果压成微信里容易核对的短列表。
export function formatCreatedEventList(events: CalendarEventForReply[], options: CalendarEventFormatOptions = {}): string {
  if (events.length === 0) return "已新增 0 个日程。";

  const wechat = options.presentation === 'wechat';
  const lines = events.map((event, index) => formatCalendarEventLine(event, index + 1, wechat ? { ...options, natural: true } : {}));
  const heading = wechat ? '记下了 ' + events.length + ' 项安排。' : '已新增 ' + events.length + ' 个日程：';
  return [heading, ...lines].join('\n');
}

// 把查询结果压成微信里容易读的短列表。
function formatEventList(events: FeishuCalendarEvent[], fallbackDate?: string, options: ActionReplyOptions = {}, range?: { startDate: string; endDate: string }): string {
  if (options.contextual) {
    const label = formatCalendarQueryLabel({ date: fallbackDate, range }, options);
    if (!events.length) return `${label}暂时没有已记录的日程。`;
    return `${label}有 ${events.length} 个已记录日程：\n${events.map((event, index) => formatCalendarEventLine(event, index + 1, { ...options, fallbackDate })).join("\n")}`;
  }
  if (events.length === 0) {
    return fallbackDate ? `没有找到 ${formatCalendarDateLabel(fallbackDate)} 的日程。` : "没有找到日程。";
  }

  const lines = events.map((event, index) => formatCalendarEventLine(event, index + 1, { fallbackDate }));
  return `找到 ${events.length} 个日程：\n${lines.join("\n")}`;
}
