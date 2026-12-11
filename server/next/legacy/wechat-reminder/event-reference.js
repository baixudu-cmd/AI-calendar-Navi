import { reminderJobStartAt } from './local-clock.js';
// 供应商实例编号来自原始发生时刻，只核对同一任务的明确系列和时间映射。
export function reminderMatchesEvent(job, eventId) {
    if (job.eventId === eventId)
        return true;
    if (!job.recurringSeriesId?.endsWith('_0') || !job.occurrenceStart)
        return false;
    const stamp = Math.floor(reminderJobStartAt(job) / 1000);
    return Number.isSafeInteger(stamp) && eventId === job.recurringSeriesId.slice(0, -1) + stamp;
}
