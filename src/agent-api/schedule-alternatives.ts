// 旧推荐无法承载的限制转为现有规划预览；不放宽条件、不移动日程，也不自动扩大委托日期。
import type { CalendarAdapter } from "../calendar/action-executor.js";
import { calendarDayInterval } from "../calendar/time-interval.js";
import type { CalendarAction } from "../contract/index.js";
import { CALENDAR_CAPABILITIES } from "../config/calendar-capabilities.js";
import { normalizeRangeAction, type RangePlanningAction } from "../contract/range-plan.js";
import type { RangePlanTask } from "../scheduler/range-planner.js";
import type { ShortTermStateStore } from "../state/index.js";
import type { ConstrainedScheduleItem } from "./todo-schedule-constraints.js";
import { proposeRangePlan } from "./range-planning.js";

type ScheduleAction = Extract<CalendarAction, { type: "propose_schedule" }>;

// 这些限制无法用旧单日全局候选可靠表达，交给支持逐项限制的规划器。
export function needsRangePreview(items: ConstrainedScheduleItem[], action: ScheduleAction): boolean {
  if(action.preferredStartTime){const [hour,minute]=action.preferredStartTime.split(':').map(Number);if(hour<9||hour>=18||minute%30!==0)return true;}
  if(!action.preferredStartTime&&!action.preferredWindow&&items.some(item=>item.preferredStartTime&&(item.preferredStartTime<'09:00'||item.preferredStartTime>='18:00')))return true;
  return items.some(item => item.durationMinutes! < 15 || item.durationMinutes! > 240 || item.splitAllowed === true || item.minBlockMinutes !== undefined)
    || (!action.date && new Set(items.map(item => item.date).filter(Boolean)).size > 1)
    || (!action.preferredWindow && !action.preferredStartTime && new Set(items.map(item => item.preferredWindow).filter(Boolean)).size > 1);
}

// 有明确单日就保留单日；否则仅使用各事项已有指定日的最小范围，没有日期时使用默认单日。
function planningRange(items: ConstrainedScheduleItem[], action: ScheduleAction, defaultDate?: string): { startDate: string; endDate: string } {
  const dates = [...new Set(items.map(item => item.date).filter((value): value is string => !!value))].sort();
  const startDate = action.date || dates[0] || defaultDate;
  const endDate = action.date || dates.at(-1) || startDate;
  if (!startDate || !endDate || !calendarDayInterval(startDate) || !calendarDayInterval(endDate)) throw new Error("请先说明这次要安排哪一天。");
  if (Date.parse(endDate) - Date.parse(startDate) > (CALENDAR_CAPABILITIES.maxPlanDays - 1) * 86400000) throw new Error("这些指定日期跨度超过7天，需要你确认分批规划；我没有丢掉其中任何待办。");
  return { startDate, endDate };
}

// 逐项保留用时来源、指定日、截止、时段和拆分许可；本轮明确的新日期或时段优先。
function planningTask(item: ConstrainedScheduleItem, index: number, action: ScheduleAction): RangePlanTask {
  const estimated = item.reasonCodes?.includes("duration_explicit") ? false : item.durationEstimated === true || item.reasonCodes?.some(code => ["duration_default_60", "duration_estimated", "duration_legacy_unverified"].includes(code));
  const preferredWindow = action.preferredWindow && action.preferredWindow !== "later" ? action.preferredWindow : action.preferredStartTime || action.preferredWindow ? undefined : item.preferredWindow;
  const preferredStartTime = action.preferredStartTime || item.preferredStartTime;
  return { id: item.sourceIds?.length === 1 ? item.sourceIds[0] : `task:${index + 1}`, title: item.title, durationMinutes: item.durationMinutes!, ...(estimated ? { durationEstimated: true } : {}),
    ...(item.excludedWindows!==undefined?{excludedWindows:item.excludedWindows}:{}),...(typeof item.excludedWindowsEstimated==='boolean'?{excludedWindowsEstimated:item.excludedWindowsEstimated}:{}),
    ...(preferredStartTime ? { preferredStartTime } : {}),
    ...((action.preferredEndTime!==undefined?action.preferredEndTime:item.preferredEndTime)?{preferredEndTime:(action.preferredEndTime!==undefined?action.preferredEndTime:item.preferredEndTime)!}:{}),
    ...(action.date || item.date ? { preferredDate: action.date || item.date } : {}), ...(item.deadline ? { deadline: item.deadline } : {}), ...(preferredWindow ? { preferredWindow } : {}),
    ...(item.priority !== undefined ? { priority: item.priority } : {}), ...(item.splitAllowed !== undefined ? { splitAllowed: item.splitAllowed } : {}), ...(item.minBlockMinutes !== undefined ? { minBlockMinutes: item.minBlockMinutes } : {}),
    ...(item.sourceIds ? { sourceIds: item.sourceIds } : {}), ...(item.location ? { location: item.location } : {}), ...(item.notes !== undefined ? { notes: item.notes } : {}), ...(item.reminderMinutes !== undefined ? { reminderMinutes: item.reminderMinutes } : {}) };
}

// 只保存可审阅的方案，全部无法排下时明确失败；任何条件调整仍需用户另行确认。
export async function previewScheduleAlternatives(input: { items: ConstrainedScheduleItem[]; action: ScheduleAction; calendar: CalendarAdapter; state: ShortTermStateStore; defaultDate?: string; now?: string; timezone?: string }): Promise<{ ok: boolean; reply: string; actionType: string }> {
  let action: RangePlanningAction;
  try {
    const range = planningRange(input.items, input.action, input.defaultDate);
    const settings = input.action.preferredStartTime ? { workStart: input.action.preferredStartTime } : input.action.preferredWindow === "later" ? { workStart: "15:00" } : undefined;
    const checked = normalizeRangeAction("plan_range", { type: "plan_range", ...range, tasks: input.items.map((item, index) => planningTask(item, index, input.action)), ...(settings ? { settings } : {}) });
    if (!checked.ok || checked.action.type !== "plan_range") return { ok: false, reply: checked.ok ? "规划参数未能核对，尚未排期。" : checked.message, actionType: "propose_schedule" };
    action = checked.action;
  } catch (error) { return { ok: false, reply: (error instanceof Error ? error.message : "规划范围尚未核对。") + " 待办仍保留，尚未排期。", actionType: "propose_schedule" }; }
  const result = await proposeRangePlan({ action, calendar: input.calendar, state: input.state, now: input.now, timezone: input.timezone });
  if (!result.ok) return result;
  const plan = input.state.snapshot().pending_plan;
  if (!plan) return { ok: false, reply: "规划方案未能保存，尚未排期。", actionType: "plan_range" };
  input.state.clearPendingSchedule();
  return { ...result, ok: plan.items.length > 0, reply: result.reply + (plan.items.length ? "" : "\n待办仍保留，尚未排期。") };
}
