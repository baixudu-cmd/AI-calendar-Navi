// 会前准备复用规划已有读取，绑定真实会议并核对确认时的当前起点，不执行新工具循环。
import { normalizeBeforeEvent } from '../contract/before-event.js';
import { calendarEventInterval } from '../calendar/time-interval.js';
// 名称只做格式归一，不推断别名或新增会议。
function normalized(value) { return value.replace(/\s+/g, '').toLowerCase(); }
// 从完整读取中唯一绑定会议，将准备任务的原有时间上界与会议开始取较早者。
export function bindBeforeEvents(tasks, events) {
    if (events.some(event => !event || typeof event.id !== 'string' || !event.id || typeof event.title !== 'string' || !event.title || !calendarEventInterval(event)) || new Set(events.map(event => event.id)).size !== events.length)
        return { ok: false, message: '没有完整读到可核对的会议，暂时无法安排会前准备。' };
    const resolved = [], bindings = [];
    for (const task of tasks) {
        if (!task.beforeEvent) {
            resolved.push(task);
            continue;
        }
        const dep = normalizeBeforeEvent(task.beforeEvent);
        if (!dep)
            return { ok: false, message: '会前准备的会议条件无效，请补充会议名称和日期。' };
        let matches = events.filter(event => (!dep.date || event.start.slice(0, 10) === dep.date) && (!task.preferredDate || event.start.slice(0, 10) === task.preferredDate) && (!dep.location || normalized(event.location || '') === normalized(dep.location)) && normalized(event.title).includes(normalized(dep.title)));
        const exact = matches.filter(event => normalized(event.title) === normalized(dep.title));
        if (exact.length)
            matches = exact;
        if (matches.length !== 1)
            return { ok: false, message: matches.length ? `日历里有多场“${dep.title}”，请补充具体日期或地点，我再安排会前准备。` : `我没有在本次日期范围内找到“${dep.title}”，请核对会议名称和日期；准备事项尚未排期。` };
        const meeting = matches[0], date = meeting.start.slice(0, 10), startTime = meeting.start.slice(11, 16);
        if (!calendarEventInterval(meeting) || !/^\d{2}:\d{2}$/.test(startTime))
            return { ok: false, message: '没有读到会议的有效开始时间，暂时无法安排会前准备。' };
        const end = task.preferredEndTime && task.preferredEndTime < startTime ? task.preferredEndTime : startTime;
        resolved.push({ ...task, beforeEvent: dep, preferredDate: date, preferredEndTime: end });
        bindings.push({ taskId: task.id, eventId: meeting.id, date, startTime });
    }
    return { ok: true, tasks: resolved, bindings };
}
// 确认只核对原绑定会议；同名新会议不能替代，当前会面提前时不能沿用旧上界。
export function verifyBeforeEventConfirmation(plan, events) {
    for (const task of plan.tasks.filter(task => task.beforeEvent)) {
        const binding = plan.beforeEventBindings?.find(item => item.taskId === task.id), matches = binding ? events.filter(event => event.id === binding.eventId) : [];
        if (!binding || matches.length !== 1)
            return { ok: false, message: '会前准备对应的原会议无法唯一核对，请先重新规划；本次没有写入。' };
        const meeting = matches[0], interval = calendarEventInterval(meeting), date = typeof meeting.start === 'string' ? meeting.start.slice(0, 10) : '';
        if (!interval || date !== binding.date || plan.items.filter(item => item.taskId === task.id).some(item => item.date !== date || (item.endDate || item.date) !== date || item.endTime > meeting.start.slice(11, 16)))
            return { ok: false, message: '原会议时间已变化，当前准备方案不能保证在会前完成，请重新规划；本次没有写入。' };
    }
    return { ok: true };
}
