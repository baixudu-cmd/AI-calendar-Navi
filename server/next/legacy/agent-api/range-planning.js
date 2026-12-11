import { bindBeforeEvents, verifyBeforeEventConfirmation } from './plan-before-event.js';
import { hasCompleteCalendarList } from '../calendar/read-completeness.js';
// 微信多日规划编排：读取真实占用、保存方案，确认前重查来源与冲突，并逐项保存写入进度。
import { formatConfirmedPlan, formatPlanPreview } from "./plan-reply.js";
import { withinTimeBounds } from '../scheduler/time-bounds.js';
import { TODO_NOTES_MAX_LENGTH } from '../contract/todo-notes.js';
import { overlapsExcludedWindows } from '../scheduler/excluded-windows.js';
import { applyConfirmedPlanTimes } from './plan-time-adjustment.js';
import { randomUUID } from 'node:crypto';
import { isSeedLiteReminder, normalizeSeedPlanningFields } from '../seed-lite/index.js';
import { planRange, RANGE_PLAN_DEFAULTS } from '../scheduler/range-planner.js';
import { normalizeRangeTask, normalizePlanSettings } from '../state/range-plan.js';
import { CALENDAR_CAPABILITIES } from '../config/calendar-capabilities.js';
import { calendarEventInterval, calendarIntervalsOverlap } from '../calendar/time-interval.js';
// 推荐只写本地方案，不写日历；旧方案被替换后，旧ID不能再确认。
export async function proposeRangePlan(input) {
    const action = input.action, old = input.state.snapshot().pending_plan;
    if (action.contextRef && (!old || old.status !== 'draft'))
        return failure('没有可继续修改的待确认方案，请重新说明规划要求。');
    let tasks = action.contextRef ? old.tasks.map(t => ({ ...t })) : action.tasks?.map(t => ({ ...t }));
    if (action.contextRef && action.tasks?.length)
        tasks = action.tasks.map(t => ({ ...t }));
    const assumptions = [];
    let activeSeeds;
    if (!tasks?.length) {
        const seeds = activeSeeds = (input.seedStore ? await input.seedStore.list() : input.state.snapshot().seed_items || []).filter(s => s.status !== 'shelved' && !isSeedLiteReminder(s));
        if (seeds.length > CALENDAR_CAPABILITIES.maxPlanTasks)
            return failure('待办超过20项，请先指定本次要安排的事项，避免漏掉内容。');
        tasks = seeds.map(s => ({ ...normalizeSeedPlanningFields(s), id: s.seedId, title: s.title, durationMinutes: s.durationMinutes ?? 60, durationEstimated: s.durationMinutes === undefined || s.durationEstimated === true, sourceIds: [s.seedId], ...(s.targetDate ? { preferredDate: s.targetDate } : {}), ...(s.notes !== undefined ? { notes: s.notes } : {}) }));
    }
    if (!tasks?.length)
        return failure('请告诉我要安排哪些事项，以及各自预计需要多久。');
    for (const change of action.taskChanges || []) {
        const index = tasks.findIndex(t => t.id === change.id);
        if (index < 0)
            return failure('没有找到要修改的方案事项，请按当前方案编号或名称说明。');
        const revised = { ...tasks[index], ...change };
        if (change.excludedWindows !== undefined && change.excludedWindowsEstimated === undefined)
            delete revised.excludedWindowsEstimated;
        if (change.startTime) {
            if (change.preferredWindow === undefined)
                delete revised.preferredWindow;
            delete revised.preferredStartTime;
            if (!change.preferredDate && !revised.preferredDate) {
                const dates = [...new Set(old?.items.filter(item => item.taskId === change.id).map(item => item.date) || [])];
                if (dates.length === 1)
                    revised.preferredDate = dates[0];
            }
        }
        for (const key of ['deadline', 'preferredDate', 'preferredWindow', 'startTime', 'preferredEndTime'])
            if (revised[key] === null)
                delete revised[key];
        const merged = normalizeRangeTask(revised);
        if (!merged)
            return failure('事项修改后的时长或日期无效，尚未替换方案。');
        tasks[index] = merged;
    }
    // 只按真实活跃来源继承缺失备注；显式备注和空串都保留用户本轮选择。
    if (tasks.some(task => task.notes === undefined && task.sourceIds?.some(id => id.startsWith('seed_')))) {
        activeSeeds ??= (input.seedStore ? await input.seedStore.list() : input.state.snapshot().seed_items || []).filter(seed => seed.status !== 'shelved' && !isSeedLiteReminder(seed));
        for (const task of tasks) {
            if (task.notes !== undefined || !task.sourceIds?.length)
                continue;
            const notes = [...new Set(task.sourceIds.flatMap(id => { const seed = activeSeeds.find(seed => seed.seedId === id); return seed?.notes !== undefined ? [seed.notes] : []; }))];
            if (notes.length) {
                const inherited = notes.join('\n');
                if (inherited.length > TODO_NOTES_MAX_LENGTH)
                    return failure('来源待办的合并备注超过2000字，请明确本次日程备注，尚未替换方案。');
                task.notes = inherited;
            }
        }
    }
    for (const task of tasks)
        if (task.durationEstimated)
            assumptions.push(`${task.title}暂按${task.durationMinutes}分钟估计。`);
    const settings = { ...(action.contextRef ? old.settings : {}), ...action.settings };
    if (settings.weekdays === undefined)
        settings.weekdays = [0, 1, 2, 3, 4, 5, 6];
    const safeSettings = normalizePlanSettings(settings);
    if (!safeSettings)
        return failure('规划工作时段或缓冲设置无效。');
    // 首次会前任务暂时无法核对时保留未排草案，用户补充日期或地点可以继续同一任务。
    const unresolved = (message) => {
        if (!old && tasks.some(task => task.beforeEvent)) {
            const instant = Date.parse(input.now || new Date().toISOString());
            input.state.update({ pending_plan: { id: 'plan:' + randomUUID(), createdAt: new Date(instant).toISOString(), expiresAt: instant + 86400000, status: 'draft', startDate: action.startDate, endDate: action.endDate, tasks: tasks, items: [], unscheduled: tasks.map(task => ({ taskId: task.id, title: task.title, reason: message })), assumptions: [], settings: safeSettings, completedCount: 0 } });
        }
        return failure(message);
    };
    let listed;
    try {
        listed = await input.calendar.listEvents({ range: { startDate: action.startDate, endDate: action.endDate } });
    }
    catch {
        return unresolved('未能读取完整日历，暂时不能据此排期；尚未写入日历。');
    }
    if (!hasCompleteCalendarList(listed))
        return unresolved('未能读取完整日历，暂时不能据此排期；尚未写入日历。');
    const dependencies = bindBeforeEvents(tasks, listed.data);
    if (!dependencies.ok)
        return unresolved(dependencies.message);
    tasks = dependencies.tasks;
    const current = localPlanningTime(input.now, input.timezone);
    const result = planRange({ notBefore: current, startDate: action.startDate, endDate: action.endDate, tasks, events: listed.data, ...safeSettings });
    if (result.ok)
        for (const item of result.unscheduled) {
            const task = tasks.find(task => task.id === item.taskId);
            if (task?.deadline && task.deadline < current.date)
                item.reason = '原截止日期' + task.deadline + '已经过去，不能补排到过去的时间。';
            else if (task?.preferredDate && task.preferredDate < current.date)
                item.reason = '原指定日期' + task.preferredDate + '已经过去，需要你确认新的日期。';
        }
    if (!result.ok)
        return failure(result.unscheduled.map(t => `${t.title}：${t.reason}`).join('\n') || '未能生成可核对的方案。');
    if (result.items.length > CALENDAR_CAPABILITIES.maxPlanParts)
        return failure('方案分段过多，请缩小本次范围或增加最小分段时长，避免部分内容被丢弃。');
    const now = Date.parse(input.now || new Date().toISOString());
    const plan = { ...(dependencies.bindings.length ? { beforeEventBindings: dependencies.bindings } : {}), id: 'plan:' + randomUUID(), createdAt: new Date(now).toISOString(), expiresAt: now + 86400000, status: 'draft', startDate: action.startDate, endDate: action.endDate, tasks, items: result.items, unscheduled: result.unscheduled, assumptions: [...assumptions, ...result.assumptions], settings: safeSettings, completedCount: 0 };
    input.state.update({ pending_plan: plan });
    return { ok: true, actionType: 'plan_range', requestId: '', reply: formatRangePlan(plan, { now: input.now, timezone: input.timezone }) };
}
// 只确认当前方案；先持久化执行状态，任何中断后都不能自动再次提交同一方案。
export async function confirmRangePlan(input) {
    let plan = input.state.snapshot().pending_plan;
    if (!plan || plan.id !== input.action.planId)
        return failure('方案已替换或不存在，请先查看当前方案，再决定是否确认。');
    if (plan.status !== 'draft')
        return failure('上次方案的执行结果需要核对，我不会重复提交。请先查询实际日历。');
    if (!input.action.confirmed) {
        input.state.update({ pending_plan: undefined });
        return { ok: true, actionType: 'confirm_plan_cancel', requestId: '', reply: '已取消这份规划方案，日历没有变化。' };
    }
    if (plan.expiresAt <= Date.parse(input.now || new Date().toISOString()))
        return failure('这份方案已过期，请重新生成并核对日历。');
    if (input.action.taskChanges) {
        const adjusted = applyConfirmedPlanTimes(plan, input.action.taskChanges);
        if (!adjusted.ok)
            return failure(adjusted.message);
        plan = adjusted.plan;
    }
    const current = localPlanningTime(input.now, input.timezone);
    if (plan.items.some(item => item.date + ' ' + item.startTime < current.date + ' ' + current.startTime))
        return failure('方案中有时段已经过去，请重新规划后确认；尚未写入日历。');
    if (!plan.items.length)
        return failure('这份方案没有可写入的时段，请先调整未排入事项。');
    // 确认前再次按任务限制核对所有分段，旧状态或精确改时不能跨过禁排时段。
    for (const item of plan.items) {
        const task = plan.tasks.find(task => task.id === item.taskId);
        if (!task || !withinTimeBounds(item.startTime, item.endTime, task, item.endDate !== undefined && item.endDate !== item.date) || overlapsExcludedWindows(item.startTime, item.endTime, task.excludedWindows, item.endDate !== undefined && item.endDate !== item.date))
            return failure('方案时段越过事项的禁排区间，请重新规划，尚未写入日历。');
    }
    const plannedTasks = new Set(plan.items.map(item => item.taskId));
    const sources = plan.tasks.filter(t => plannedTasks.has(t.id)).flatMap(t => t.sourceIds || []).filter(id => id.startsWith('seed_'));
    if (sources.length) {
        if (!input.seedStore)
            return failure('无法核对方案引用的待办，尚未写入日历。');
        const active = new Set((await input.seedStore.list()).filter(s => s.status !== 'shelved').map(s => s.seedId));
        if (sources.some(id => !active.has(id)))
            return failure('方案中有待办已经结束或搁置，请先重新规划，尚未写入日历。');
    }
    const events = plan.items.map(item => ({ title: item.partCount > 1 ? `${item.title}（${item.partNumber}/${item.partCount}）` : item.title, date: item.date, startTime: item.startTime, endTime: item.endTime, ...(item.endDate ? { endDate: item.endDate } : {}), ...(item.location ? { location: item.location } : {}), ...(item.notes !== undefined ? { notes: item.notes } : {}), ...(item.reminderAtStart === true ? { reminderAtStart: true } : {}), ...(item.reminderMinutes !== undefined ? { reminderMinutes: item.reminderMinutes } : {}), ...(item.partNumber === item.partCount && item.sourceIds?.length ? { sourceIds: item.sourceIds } : {}) }));
    const listed = await input.calendar.listEvents({ range: { startDate: plan.startDate, endDate: plan.endDate } });
    if (!hasCompleteCalendarList(listed))
        return failure('未能读取完整日历，本次没有写入，请稍后再确认。');
    const dependencyCheck = verifyBeforeEventConfirmation(plan, listed.data);
    if (!dependencyCheck.ok)
        return failure(dependencyCheck.message);
    const buffer = plan.settings.bufferMinutes ?? RANGE_PLAN_DEFAULTS.bufferMinutes;
    for (const busy of listed.data) {
        if (busy.busy === false)
            continue;
        const interval = busy.end ? calendarEventInterval(busy) : null;
        if (!interval)
            return failure('已有忙碌日程缺少可核对的起止时间，本次没有写入，请先核对日历。');
        for (const event of events) {
            const slot = calendarEventInterval({ start: event.date + ' ' + event.startTime, end: (event.endDate || event.date) + ' ' + event.endTime });
            if (!slot)
                return failure('方案时段无法核对，本次没有写入，请重新规划。');
            if (calendarIntervalsOverlap(slot, { startMinute: interval.startMinute - buffer, endMinute: interval.endMinute + buffer }))
                return failure('日历已出现新的占用或缓冲不足，这份方案尚未写入。请重新规划后再确认。');
        }
    }
    if (!input.save)
        return failure('暂时无法保存确认进度，本次没有写入日历。');
    input.state.update({ pending_plan: { ...plan, status: 'executing' } });
    try {
        await input.save();
    }
    catch {
        input.state.update({ pending_plan: { ...plan, status: 'draft' } });
        return failure('未能保存确认进度，本次没有写入日历，请稍后再试。');
    }
    let completed = 0;
    const confirmedEvents = [];
    const warnings = new Set();
    for (const event of events) {
        let result;
        try {
            result = await input.execute(event);
        }
        catch {
            input.state.update({ pending_plan: { ...plan, status: 'uncertain', completedCount: completed } });
            await saveUncertain(input.save);
            return failure(`方案执行中断，已有${completed}段获得创建确认，其余结果需要核对；请先查询日历，不要重复确认。${[...warnings].join('')}`, completed > 0);
        }
        if (!result.ok || !result.calendarChanged) {
            input.state.update({ pending_plan: { ...plan, status: 'uncertain', completedCount: completed } });
            await saveUncertain(input.save);
            return failure(`已有${completed}段获得创建确认。${result.reply}\n请先核对实际日历，我不会自动重复提交方案。${[...warnings].join('')}`, completed > 0 || result.calendarChanged === true);
        }
        if (result.postWriteWarning)
            warnings.add(result.postWriteWarning);
        if (result.confirmedEvents)
            confirmedEvents.push(...result.confirmedEvents);
        completed++;
        input.state.update({ pending_plan: { ...plan, status: 'executing', completedCount: completed } });
        try {
            await input.save();
        }
        catch {
            input.state.update({ pending_plan: { ...plan, status: 'uncertain', completedCount: completed } });
            return failure(`已创建${completed}段，但进度保存未获确认。请先核对日历，不要重复确认。${[...warnings].join('')}`, true);
        }
    }
    input.state.update({ pending_plan: undefined });
    const remaining = plan.unscheduled.length ? `\n仍未排入：${plan.unscheduled.map(t => `${t.title}（${t.reason}）`).join('；')}` : '';
    return { ok: true, calendarChanged: true, actionType: 'confirm_plan', requestId: '', reply: (confirmedEvents.length === completed ? formatConfirmedPlan(confirmedEvents, plan.unscheduled, { now: input.now, timezone: input.timezone }) : `已按确认方案创建${completed}段日程。${remaining}`) + [...warnings].join('') };
}
// 方案展示保留每项时间、拆分编号、未排原因和估算，不能用一句成功掩盖遗漏。
export function formatRangePlan(plan, options = {}) { return formatPlanPreview(plan, options); }
// 选择只提出哪些原条件可以由用户调整，不修改当前任务、日历或确认状态。
function rangeAdjustmentChoices(plan) {
    const missing = new Set(plan.unscheduled.map(item => item.taskId)), choices = [];
    for (const task of plan.tasks.filter(item => missing.has(item.id))) {
        if (task.deadline && task.preferredDate && task.preferredDate > task.deadline) {
            choices.push('“' + task.title + '”需要你确认：把指定日期调整到' + task.deadline + '或之前，或把截止日调整到' + task.preferredDate + '或之后；我会按你选的条件重新核对日历。原条件尚未改动。');
            continue;
        }
        const options = [];
        if (task.deadline)
            options.push('调整原截止日' + task.deadline);
        if (task.preferredDate)
            options.push('调整原指定日' + task.preferredDate);
        if (task.preferredWindow)
            options.push('扩大原' + { morning: '上午', afternoon: '下午', evening: '晚间' }[task.preferredWindow] + '时段');
        if (!task.splitAllowed)
            options.push('允许拆分，最小分段再由你确认');
        if (!options.length)
            options.push('指定其他日期或可安排时段');
        choices.push('“' + task.title + '”可选调整：' + options.join('；') + '。这些都需要你确认，我没有改动原条件。');
    }
    return choices;
}
// 未知结果尽力落盘；失败原因不能掩盖已经发生的日历操作。
async function saveUncertain(save) { try {
    await save();
}
catch {
    console.warn('方案结果待核对，执行状态未能再次保存。');
} }
// 统一业务错误说明，保留已发生的写入事实。
function failure(reply, changed = false) { return { ok: false, actionType: 'range_plan', requestId: '', reply, ...(changed ? { calendarChanged: true } : {}) }; }
// 按业务时区计算当前分钟，避开已经过去的窗口；秒数向后取整，防止新方案立即过时。
export function localPlanningTime(now, timezone = 'Asia/Shanghai') { const instant = new Date(now || Date.now()); if (instant.getUTCSeconds() || instant.getUTCMilliseconds())
    instant.setUTCMinutes(instant.getUTCMinutes() + 1, 0, 0); const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(instant); const get = (type) => parts.find(p => p.type === type).value; return { date: get('year') + '-' + get('month') + '-' + get('day'), startTime: get('hour') + ':' + get('minute') }; }
