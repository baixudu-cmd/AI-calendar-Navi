// 将提醒任务映射到具体日程实例，供更新与撤销提醒共用。
import { reminderJobStartAt } from './local-clock.js';
// 供应商实例编号来自原始发生时刻，只核对同一任务的明确系列和时间映射。
export function reminderMatchesEvent(job: {
    eventId: string;
    recurringSeriesId?: string;
    occurrenceStart?: string;
    dueAt: string;
    leadMinutes: number;
}, eventId: string): boolean {
    if (job.eventId === eventId)
        return true;
    if (!job.recurringSeriesId?.endsWith('_0') || !job.occurrenceStart)
        return false;
    const stamp = Math.floor(reminderJobStartAt(job) / 1000);
    return Number.isSafeInteger(stamp) && eventId === job.recurringSeriesId.slice(0, -1) + stamp;
}
