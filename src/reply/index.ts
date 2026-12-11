// 回执层：只根据动作合同和工具执行结果生成用户可见短回复。

import {formatClarification} from "./clarification.js";
import {CALENDAR_CAPABILITIES} from "../config/calendar-capabilities.js";
import type { CalendarExecutionResult } from "../calendar/action-executor.js";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import type { CalendarAction } from "../contract/index.js";
import { businessQuestionForMissing, SCOPE_DECLINE_REPLY, type BusinessQuestionContext } from "../business-scope/index.js";
import { formatCalendarDateLabel, formatCalendarEventDetail, formatCalendarEventLine, formatCalendarQueryLabel, type CalendarEventFormatOptions } from "./event-format.js";

export type ActionReplyOptions = CalendarEventFormatOptions & { contextual?: boolean; clarification?: BusinessQuestionContext };

// 根据动作和工具结果生成回执；不能从用户原文猜测是否成功。
export function buildActionReply(action: CalendarAction, result?: CalendarExecutionResult, options: ActionReplyOptions = {}): string {
  if (action.type === "scope_decline") return SCOPE_DECLINE_REPLY;
  if (action.type === "clarify") return action.responseMode||action.createDraft?.preferredWindow||action.missing.includes("confirmed")?formatClarification(action,options):businessQuestionForMissing(action.missing, options.contextual ? { ...action.createDraft, ...options, ...options.clarification } : undefined);
  if (!result) return "没有执行日历工具。";
  if (!result.ok) {
    if ("partialData" in result) {
      const completed = result.partialData.length > 0 ? formatCreatedEventList(result.partialData) + "\n\n" : "";
      const skipped = result.unexecutedItems.length > 0 ? `\n尚未提交：${result.unexecutedItems.map((item) => item.event.title).join("、")}。` : "";
      return `${completed}第 ${result.failedItem.itemNumber} 项“${result.failedItem.event.title}”未获成功确认：${result.message}${skipped}\n请先查询核对失败项，不要重复提交整批日程。`;
    }
    return `没有成功：${result.message}`;
  }

  if (Array.isArray(result.data)) {
    if (action.type === "create_events") return formatCreatedEventList(result.data);
    return formatEventList(result.data, action.type === "list_events" ? action.date : undefined, options, action.type === "list_events" ? action.range : undefined);
  }

  if (action.type === "create_event") return `已新增日程：\n${formatCalendarEventDetail(result.data, options)}`;
  if (action.type === "create_recurring_event") return `已新增重复日程：\n${formatCalendarEventDetail(result.data)}\n已核对首次日期起${CALENDAR_CAPABILITIES.recurringConflictDays}天内的冲突；重复提醒按未来${CALENDAR_CAPABILITIES.recurringReminderDays}天滚动续接，不补发已经过期的提醒。`;
  if (action.type === "update_event") return `已修改日程：\n${formatCalendarEventDetail(result.data)}`;
  return `已处理：${result.data.title}`;
}

// 把批量创建结果压成微信里容易核对的短列表。
function formatCreatedEventList(events: FeishuCalendarEvent[]): string {
  if (events.length === 0) return "已新增 0 个日程。";

  const lines = events.map((event, index) => formatCalendarEventLine(event, index + 1));
  return `已新增 ${events.length} 个日程：\n${lines.join("\n")}`;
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
