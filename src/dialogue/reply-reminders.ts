// 只投影用户当前的微信提醒事实，供日程回复引用。
import type { WechatReminderJob } from '../wechat-reminder/index.js';
import { reminderMatchesEvent } from '../wechat-reminder/event-reference.js';
import { calendarEventInterval } from '../calendar/time-interval.js';
// 读取缺失或无效时保持unknown，空数组只在本次完整读取后代表没有当前任务。
type ReminderRead = {
    coverage: 'complete' | 'unavailable';
    jobs?: readonly WechatReminderJob[];
    readAt?: string;
};

export function projectReminderFacts(events: ReadonlyMap<string, { ref: string }>, input: ReminderRead) {
    return [...events].map(([eventId, event], index) => {
        const base = { ref: 'reminder:' + (index + 1), eventRef: event.ref, source: 'current_wechat_queue', authorityForWrites: false, coverage: 'unavailable' as const, advanceMinutesPending: null, atStartPending: null, jobs: [] };
        if (input.coverage !== 'complete' || !Array.isArray(input.jobs) || !input.readAt || !Number.isFinite(Date.parse(input.readAt)))
            return base;
        try {
            const related = input.jobs.filter((job: WechatReminderJob) => reminderMatchesEvent(job, eventId));
            if (related.length > 32)
                throw Error('reminder fact budget');
            const jobs = related.map(job => {
                if (!['pending', 'sent', 'failed'].includes(job.status) || !Number.isSafeInteger(job.leadMinutes) || job.leadMinutes < 0 || job.leadMinutes > 20160 || job.leadMinutes === 0 && job.leadSource !== 'at_start' || !calendarEventInterval({ start: job.start }) || !Number.isFinite(Date.parse(job.dueAt)))
                    throw Error('invalid reminder fact');
                return { kind: job.leadSource === 'at_start' ? 'at_start' as const : 'advance' as const, leadMinutes: job.leadMinutes, start: job.start, dueAt: job.dueAt, status: job.status, ...(job.deliveryUncertain ? { deliveryUncertain: true } : {}), ...(job.occurrenceExpired ? { occurrenceExpired: true } : {}) };
            });
            const active = jobs.filter(job => job.status !== 'sent' && !job.occurrenceExpired);
            return { ...base, coverage: 'complete' as const, readAt: input.readAt, jobs, advanceMinutesPending: [...new Set(active.filter(job => job.kind === 'advance').map(job => job.leadMinutes))], atStartPending: active.some(job => job.kind === 'at_start') };
        }
        catch {
            return base;
        }
    });
}
