import { formatCalendarEventDetail } from '../reply/event-format.js';
import { RANGE_PLAN_DEFAULTS } from '../scheduler/range-planner.js';
// 成功回执列出真正创建的最终起止，未排入部分继续明确保留。
export function formatConfirmedPlan(created, unscheduled = [], options = {}) {
    const lines = created.length ? ['已排进日历：', ...created.map((event, index) => (created.length > 1 ? `${index + 1}. ` : '') + formatCalendarEventDetail(event, { ...options, natural: true, details: true }))] : ['本次没有日程获得创建确认。'];
    if (unscheduled.length)
        lines.push('还没排入：' + unscheduled.map(task => `${task.title}（${task.reason}）`).join('；'));
    return lines.join('\n');
}
// 预览先展示安排或未排原因，估算和实际限制集中说明，避免重复列出全天星期。
export function formatPlanPreview(plan, options = {}) {
    const lines = [];
    if (plan.items.length) {
        lines.push('先这样安排，确认后再写入日历：');
        for (const [index, item] of plan.items.entries())
            lines.push(`${index + 1}. ` + formatCalendarEventDetail({ id: '', title: item.title + (item.partCount > 1 ? `（第${item.partNumber}/${item.partCount}段）` : ''), start: `${item.date} ${item.startTime}`, end: `${item.endDate || item.date} ${item.endTime}`, location: item.location }, { ...options, natural: true, details: true }));
    }
    if (plan.unscheduled.length)
        lines.push(...plan.unscheduled.map(task => `“${task.title}”还排不下：${task.reason}`));
    const estimates = plan.tasks.filter(task => task.durationEstimated).map(task => `“${task.title}”暂按${task.durationMinutes}分钟估计`);
    if (estimates.length)
        lines.push(estimates.join('；') + '。');
    const exclusions = plan.tasks.filter(task => task.excludedWindows?.length).map(task => `“${task.title}”${task.excludedWindowsEstimated ? '本方案暂拟避开' : '避开'}${task.excludedWindows.map(window => `${window.startTime}–${window.endTime}`).join('、')}`);
    if (exclusions.length)
        lines.push(exclusions.join('；') + '。');
    const weekdays = plan.settings.weekdays, restrictions = [];
    if (weekdays && new Set(weekdays).size < 7)
        restrictions.push('只排' + weekdays.map(day => ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][day]).join('、'));
    restrictions.push(`${plan.settings.workStart || RANGE_PLAN_DEFAULTS.workStart}–${plan.settings.workEnd || RANGE_PLAN_DEFAULTS.workEnd}，预留${plan.settings.bufferMinutes ?? RANGE_PLAN_DEFAULTS.bufferMinutes}分钟间隔`);
    if (plan.tasks.some(task => task.splitAllowed && task.minBlockMinutes === undefined))
        restrictions.push(`可拆分任务暂按每段至少${RANGE_PLAN_DEFAULTS.minBlockMinutes}分钟`);
    lines.push(restrictions.join('；') + '。');
    if (plan.unscheduled.length) {
        const task = plan.tasks.find(task => task.id === plan.unscheduled[0].taskId);
        if (task?.deadline && task.preferredDate && task.preferredDate > task.deadline)
            lines.push(`“${task.title}”的指定日期晚于截止日，你想调整哪一个日期？`);
        else if (task?.preferredWindow)
            lines.push(`你愿意把“${task.title}”放到${{ morning: '上午', afternoon: '下午', evening: '晚上' }[task.preferredWindow]}以外，还是换一天？`);
        else
            lines.push('你想扩大可安排的日期，还是调整事项用时？');
        if (plan.items.length)
            lines.push('已排出的部分也还没有写入日历。');
        else
            lines.push('目前尚未写入日历。');
    }
    return lines.join('\n');
}
