import { formatCalendarEventDetail } from "../reply/event-format.js";
import { calendarDayInterval } from "../calendar/time-interval.js";
import { CALENDAR_CAPABILITIES } from "../config/calendar-capabilities.js";
import { normalizeRangeAction } from "../contract/range-plan.js";
import { proposeRangePlan } from "./range-planning.js";
// 这些限制无法用旧单日全局候选可靠表达，交给支持逐项限制的规划器。
export function needsRangePreview(items, action) {
    if (action.preferredWindow === "evening" || items.some(item => item.preferredWindow === "evening"))
        return true;
    if (action.preferredStartTime) {
        const [hour, minute] = action.preferredStartTime.split(':').map(Number);
        if (hour < 9 || hour >= 18 || minute % 30 !== 0)
            return true;
    }
    if (items.some(item => item.preferredStartTime && (item.preferredStartTime < '09:00' || item.preferredStartTime >= '18:00') ||
        item.preferredEndTime && item.preferredEndTime <= '09:00'))
        return true;
    return items.some(item => item.durationMinutes < 15 || item.durationMinutes > 240 || item.splitAllowed === true || item.minBlockMinutes !== undefined)
        || (!action.date && new Set(items.map(item => item.date).filter(Boolean)).size > 1)
        || (!action.preferredWindow && !action.preferredStartTime && new Set(items.map(item => item.preferredWindow).filter(Boolean)).size > 1);
}
// 有明确单日就保留单日；否则仅使用各事项已有指定日的最小范围，没有日期时使用默认单日。
function planningRange(items, action, defaultDate) {
    const dates = [...new Set(items.map(item => item.date).filter((value) => !!value))].sort();
    const startDate = action.date || dates[0] || defaultDate;
    const endDate = action.date || dates.at(-1) || startDate;
    if (!startDate || !endDate || !calendarDayInterval(startDate) || !calendarDayInterval(endDate))
        throw new Error("请先说明这次要安排哪一天。");
    if (Date.parse(endDate) - Date.parse(startDate) > (CALENDAR_CAPABILITIES.maxPlanDays - 1) * 86400000)
        throw new Error("这些指定日期跨度超过7天，需要你确认分批规划；我没有丢掉其中任何待办。");
    return { startDate, endDate };
}
// 逐项保留用时来源、指定日、截止、时段和拆分许可；本轮明确的新日期或时段优先。
function planningTask(item, index, action) {
    const estimated = item.reasonCodes?.includes("duration_explicit") ? false : item.durationEstimated === true || item.reasonCodes?.some(code => ["duration_default_60", "duration_estimated", "duration_legacy_unverified"].includes(code));
    const preferredWindow = action.preferredWindow && action.preferredWindow !== "later" ? action.preferredWindow : action.preferredStartTime || action.preferredWindow ? undefined : item.preferredWindow;
    const preferredStartTime = action.preferredStartTime || item.preferredStartTime;
    return { id: item.sourceIds?.length === 1 ? item.sourceIds[0] : `task:${index + 1}`, title: item.title, durationMinutes: item.durationMinutes, ...(estimated ? { durationEstimated: true } : {}),
        ...(item.excludedWindows !== undefined ? { excludedWindows: item.excludedWindows } : {}), ...(typeof item.excludedWindowsEstimated === 'boolean' ? { excludedWindowsEstimated: item.excludedWindowsEstimated } : {}),
        ...(preferredStartTime ? { preferredStartTime } : {}),
        ...((action.preferredEndTime !== undefined ? action.preferredEndTime : item.preferredEndTime) ? { preferredEndTime: (action.preferredEndTime !== undefined ? action.preferredEndTime : item.preferredEndTime) } : {}),
        ...(action.date || item.date ? { preferredDate: action.date || item.date } : {}), ...(item.deadline ? { deadline: item.deadline } : {}), ...(preferredWindow ? { preferredWindow } : {}),
        ...(item.priority !== undefined ? { priority: item.priority } : {}), ...(item.splitAllowed !== undefined ? { splitAllowed: item.splitAllowed } : {}), ...(item.minBlockMinutes !== undefined ? { minBlockMinutes: item.minBlockMinutes } : {}),
        ...(item.sourceIds ? { sourceIds: item.sourceIds } : {}), ...(item.location ? { location: item.location } : {}), ...(item.notes !== undefined ? { notes: item.notes } : {}), ...(item.reminderMinutes !== undefined ? { reminderMinutes: item.reminderMinutes } : {}) };
}
// 本轮明确的早晚限制可超出常规办公时间，仍限指定日期、不跨到第二天。
function previewSettings(tasks, action) {
    const lower = tasks.map(task => task.preferredStartTime).filter((value) => Boolean(value)).sort();
    const early = lower[0] && lower[0] < "09:00" ? lower[0] : undefined;
    const earlyEnd = tasks.map(task => task.preferredEndTime).filter((value) => Boolean(value && value <= "09:00")).sort()[0];
    const workStart = early || (earlyEnd ? (earlyEnd <= "06:00" ? "00:00" : "06:00") : undefined)
        || (action.preferredWindow === "later" ? "15:00" : undefined);
    const late = tasks.some(task => task.preferredWindow === "evening" || task.preferredStartTime && task.preferredStartTime >= "18:00");
    return { ...(workStart ? { workStart } : {}), ...(late ? { workEnd: "24:00" } : {}) };
}
// 短问短答只报候选和下一步，排不下时明确保留用户给的原窗口。
function singleWindowReply(plan, input) {
    if (plan.tasks.length !== 1)
        return;
    const [task] = plan.tasks;
    if (!task.preferredStartTime && !task.preferredEndTime || task.splitAllowed || task.deadline || task.excludedWindows?.length)
        return;
    const [item] = plan.items;
    if (item && plan.items.length === 1) {
        const slot = formatCalendarEventDetail({
            id: "", title: item.title, start: item.date + " " + item.startTime,
            end: (item.endDate || item.date) + " " + item.endTime, location: item.location,
        }, { ...input, natural: true, details: true });
        return slot + "，要我记下来吗？";
    }
    if (plan.startDate !== plan.endDate || plan.items.length)
        return;
    const window = task.preferredStartTime && task.preferredEndTime ? task.preferredStartTime + "–" + task.preferredEndTime
        : task.preferredStartTime ? task.preferredStartTime + " 以后" : task.preferredEndTime + " 之前";
    return window + "没有合适的空档，要换个时段吗？";
}
// 只保存可审阅的方案，全部无法排下时明确失败；任何条件调整仍需用户另行确认。
export async function previewScheduleAlternatives(input) {
    let action;
    try {
        const range = planningRange(input.items, input.action, input.defaultDate);
        const tasks = input.items.map((item, index) => planningTask(item, index, input.action));
        const settings = previewSettings(tasks, input.action);
        const checked = normalizeRangeAction("plan_range", { type: "plan_range", ...range, tasks, settings });
        if (!checked.ok || checked.action.type !== "plan_range")
            return { ok: false, reply: checked.ok ? "规划参数未能核对，尚未排期。" : checked.message, actionType: "propose_schedule" };
        action = checked.action;
    }
    catch (error) {
        return { ok: false, reply: (error instanceof Error ? error.message : "规划范围尚未核对。") + " 尚未写入日历。", actionType: "propose_schedule" };
    }
    const result = await proposeRangePlan({ action, calendar: input.calendar, state: input.state, now: input.now, timezone: input.timezone });
    if (!result.ok)
        return result;
    const plan = input.state.snapshot().pending_plan;
    if (!plan)
        return { ok: false, reply: "规划方案未能保存，尚未排期。", actionType: "plan_range" };
    input.state.clearPendingSchedule();
    // 方案保留任务不能证明已经写入待办收件箱；全部或部分排不下都说明实际保存位置。
    const remaining = plan.unscheduled.length ? "\n没有排进去的事项仍保留在这份方案中。" : "";
    return { ...result, ok: plan.items.length > 0, reply: singleWindowReply(plan, input) ?? (result.reply + remaining) };
}
