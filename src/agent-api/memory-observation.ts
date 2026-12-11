// 交互观察与排程反馈：只记录已发生的结果，不决定或执行日历操作。

import type { CalendarAction } from "../contract/index.js";
import type { MemoryDreamScheduleFeedback } from "../memory-dream/index.js";
import type { PendingScheduleState } from "../state/index.js";
import type { CalendarAgentRequest, CalendarAgentResponse } from "./types.js";

// 记录请求与执行回执，记录失败不改变已经完成的日程操作。
export async function recordMemoryDreamObservation(input: CalendarAgentRequest, result: CalendarAgentResponse, requestId: string) {
  if (!input.memoryDreamStore) return;
  try {
    await input.memoryDreamStore.addObservation({
      observedAt: input.now || new Date().toISOString(),
      requestId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      sourceText: input.text || (input.media ? "用户发送了一张图片" : ""),
      ...(input.media?.type ? { mediaType: input.media.type } : {}),
      actionType: result.actionType,
      ok: result.ok,
      reply: result.reply,
      ...(result.createdEvents ? { createdEvents: result.createdEvents } : {}),
      ...(result.scheduleFeedback ? { scheduleFeedback: result.scheduleFeedback } : {}),
    });
  } catch (error) {
    console.warn(`memory dream observation skipped: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

// 根据明确的排程确认动作记录时间和提醒偏好变化。
export function buildScheduleFeedback(
  action: Extract<CalendarAction, { type: "confirm_schedule" }>,
  pendingSchedule: PendingScheduleState | undefined,
): MemoryDreamScheduleFeedback | undefined {
  if (!pendingSchedule) return undefined;
  if (!action.confirmed) {
    return { kind: "schedule_canceled", reasonCodes: ["schedule_feedback_canceled"] };
  }

  const option = pendingSchedule.options.find((candidate) => candidate.optionNumber === (action.optionNumber || 1));
  const changedStartTimes = uniqueStrings((action.itemChanges || []).map((item) => item.startTime).filter((time): time is string => Boolean(time)));
  const changedDates = uniqueStrings((action.itemChanges || []).map((item) => item.date).filter((date): date is string => Boolean(date)));
  if (changedStartTimes.length > 0 || changedDates.length > 0) {
    return {
      kind: "schedule_time_changed",
      ...(changedDates.length === 1 ? { targetDate: changedDates[0] } : {}),
      preferredStartTimes: changedStartTimes,
      reasonCodes: [
        ...(changedDates.length > 0 ? ["schedule_feedback_changed_date"] : []),
        ...(changedStartTimes.length > 0 ? ["schedule_feedback_changed_time"] : []),
      ],
    };
  }

  const changedReminderMinutes = uniqueReminderMinutes((action.itemChanges || []).flatMap((item) => normalizeReminderMinutesList(item.reminderMinutes)));
  if (changedReminderMinutes.length > 0) {
    return {
      kind: "schedule_reminder_changed",
      preferredReminderMinutes: changedReminderMinutes,
      reasonCodes: changedReminderMinutes.includes(0) ? ["schedule_feedback_reminder_disabled"] : ["schedule_feedback_reminder_changed"],
    };
  }

  if (option && action.optionNumber && action.optionNumber !== 1) {
    return {
      kind: "schedule_option_selected",
      preferredStartTimes: uniqueStrings(option.items.map((item) => item.startTime)),
      reasonCodes: ["schedule_feedback_selected_option"],
    };
  }

  return undefined;
}

// 将提醒偏好整理为最多三个有效提前量。
function normalizeReminderMinutesList(value: number | number[] | undefined): number[] {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return [value];
  if (!Array.isArray(value)) return [];
  const positives = [...new Set(value.filter((item): item is number => Number.isInteger(item) && item > 0))].sort((a, b) => b - a).slice(0, 3);
  if (positives.length > 0) return positives;
  return value.some((item) => item === 0) ? [0] : [];
}

// 合并提醒提前量，保留显式关闭提醒的信号。
function uniqueReminderMinutes(values: number[]): number[] {
  const positives = [...new Set(values.filter((item) => Number.isInteger(item) && item > 0))].sort((a, b) => b - a).slice(0, 3);
  if (positives.length > 0) return positives;
  return values.some((item) => item === 0) ? [0] : [];
}

// 去除偏好列表里的空白与重复值。
function uniqueStrings(values: string[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}
