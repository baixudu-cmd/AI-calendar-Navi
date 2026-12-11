// 确认方案时只移动明确选中的单段任务，其余任务保持原位，失败保留原草案。
import { withinTimeBounds } from '../scheduler/time-bounds.js';
import { overlapsExcludedWindows } from '../scheduler/excluded-windows.js';
import { normalizeRangeTask } from '../state/range-plan.js';
import { calendarEventInterval, calendarIntervalsOverlap } from '../calendar/time-interval.js';
import { RANGE_PLAN_DEFAULTS } from '../scheduler/range-planner.js';
// 将明确时刻转成当天分钟，不解析用户自然语言。
function minute(time) { const [hour, min] = time.split(':').map(Number); return hour * 60 + min; }
// 校验实际方案内部的固定时段、工作窗口、截止日和相互缓冲。
export function applyConfirmedPlanTimes(plan, changes) {
    const candidate = structuredClone(plan), seen = new Set();
    for (const change of changes) {
        if (!change || Object.keys(change).some(key => !['id', 'startTime', 'startTimeEvidence', 'preferredDate'].includes(key)) || seen.has(change.id))
            return { ok: false, message: '请逐项明确要修改的方案任务，不能重复或夹带其他变更。' };
        seen.add(change.id);
        const taskIndex = candidate.tasks.findIndex(task => task.id === change.id), indices = candidate.items.map((item, index) => item.taskId === change.id ? index : -1).filter(index => index >= 0);
        if (taskIndex < 0 || indices.length !== 1 || candidate.items[indices[0]].partCount !== 1)
            return { ok: false, message: '没有唯一可调整的单段事项；拆分任务或未排入任务请先重新预览。' };
        const item = candidate.items[indices[0]];
        if (change.preferredDate !== undefined && change.preferredDate !== item.date)
            return { ok: false, message: '修改日期请先重新预览，再确认新的方案；本次没有写入。' };
        const task = normalizeRangeTask({ ...candidate.tasks[taskIndex], startTime: change.startTime, preferredDate: item.date, preferredWindow: undefined });
        if (!task)
            return { ok: false, message: '指定时刻无法核对，原方案仍保留。' };
        const start = minute(change.startTime), end = start + item.durationMinutes, workStart = minute(plan.settings.workStart || RANGE_PLAN_DEFAULTS.workStart), workEnd = minute(plan.settings.workEnd || RANGE_PLAN_DEFAULTS.workEnd);
        if (start < workStart || end > workEnd || end > 1440 || task.deadline && item.date > task.deadline)
            return { ok: false, message: '指定时刻超出原工作窗口或截止条件，请先调整方案，尚未写入。' };
        const endTime = end === 1440 ? '00:00' : String(Math.floor(end / 60)).padStart(2, '0') + ':' + String(end % 60).padStart(2, '0');
        if (!withinTimeBounds(change.startTime, endTime, task, end === 1440))
            return { ok: false, message: '指定时刻超出事项可安排时间窗口，请先调整方案，尚未写入。' };
        if (overlapsExcludedWindows(change.startTime, endTime, task.excludedWindows, end === 1440))
            return { ok: false, message: '指定时刻越过事项的禁排区间，请先调整方案，尚未写入。' };
        candidate.tasks[taskIndex] = task;
        candidate.items[indices[0]] = { ...item, startTime: change.startTime, endTime: end === 1440 ? '00:00' : String(Math.floor(end / 60)).padStart(2, '0') + ':' + String(end % 60).padStart(2, '0'), ...(end === 1440 ? { endDate: new Date(Date.parse(item.date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10) } : { endDate: undefined }) };
    }
    const buffer = plan.settings.bufferMinutes ?? RANGE_PLAN_DEFAULTS.bufferMinutes;
    for (let i = 0; i < candidate.items.length; i++)
        for (let j = i + 1; j < candidate.items.length; j++) {
            const interval = (item) => calendarEventInterval({ start: item.date + ' ' + item.startTime, end: (item.endDate || item.date) + ' ' + item.endTime });
            const a = interval(candidate.items[i]), b = interval(candidate.items[j]);
            if (!a || !b || calendarIntervalsOverlap(a, { startMinute: b.startMinute - buffer, endMinute: b.endMinute + buffer }))
                return { ok: false, message: '指定时刻与方案其他事项冲突或缓冲不足，其余事项没有移动，尚未写入。' };
        }
    return { ok: true, plan: candidate };
}
