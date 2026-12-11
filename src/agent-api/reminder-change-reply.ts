// 提醒回执只描述已成功保存的微信设置，不把参数请求或队列保存说成通知送达。
import type {CalendarAction} from '../contract/index.js';

// 只有实际日历修改及提醒同步都成功，才确认这一场的明确提醒变化。
export function reminderChangeReply(action:CalendarAction,verified:boolean):string|undefined{
 if(!verified||action.type!=='update_event')return;
 const patch=action.patch;
 if(patch.reminderAtStart===true)return '已记录这场日程的到点提醒。';
 if(patch.reminderMinutes===0)return '已关闭这场日程的微信提前提醒，日程保留。';
 if(patch.reminderMinutes!==undefined){const minutes=Array.isArray(patch.reminderMinutes)?patch.reminderMinutes:[patch.reminderMinutes];return '已记录这场日程的微信提醒：提前'+minutes.join('、')+'分钟。';}
}

import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import type { WechatReminderJob, WechatReminderStore } from '../wechat-reminder/index.js';
import { reminderMatchesEvent } from '../wechat-reminder/event-reference.js';
import { reminderJobStartAt, reminderStartAt } from '../wechat-reminder/local-clock.js';
import { naturalDateLabel } from '../reply/event-format.js';
import { reminderSettings } from './post-write.js';
// 同一天只写一次日期，跨午夜时分别标明两天。
function formatReminderTimes(jobs: readonly WechatReminderJob[], now: string | undefined, timezone: string) {
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const byDate = new Map<string, string[]>();
    for (const job of [...jobs].sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))) {
        const parts = Object.fromEntries(formatter.formatToParts(new Date(job.dueAt)).map(part => [part.type, part.value]));
        const date = [parts.year, parts.month, parts.day].join('-');
        byDate.set(date, [...byDate.get(date) || [], parts.hour + ':' + parts.minute]);
    }
    return [...byDate].map(([date, times]) => naturalDateLabel(date, { now, timezone }) + ' ' + times.join('、')).join('，');
}
// 回执只用当前提醒队列里的任务时间，普通新建日程不额外说明默认提醒。
export async function verifiedReminderChangeReply(action: CalendarAction, verified: boolean, store: Pick<WechatReminderStore, "list"> | undefined, written: FeishuCalendarEvent | FeishuCalendarEvent[] | undefined, now?: string, timezone = 'Asia/Shanghai') {
    if (!verified || !store || !written)
        return;
    const requests = action.type === 'update_event' ? [action.patch] :
        action.type === 'create_event' || action.type === 'create_recurring_event' ? [action.event] : action.type === 'create_events' ? action.events : [];
    const events = Array.isArray(written) ? written : [written];
    const explicit = requests.map((request, index) => ({ request, event: events[index] })).filter(({ request, event }) => event &&
        (request.reminderAtStart === true || request.reminderMinutes !== undefined || action.type === 'update_event' && request.reminderAtStart === false));
    if (!explicit.length)
        return;
    try {
        const jobs = await store.list();
        const cutoff = now ? Date.parse(now) : Number.NEGATIVE_INFINITY;
        const lines = explicit.flatMap(({ request, event }) => {
            const active = jobs.filter(job => reminderMatchesEvent(job, event.id) && job.status !== 'sent' && !job.deliveryUncertain && !job.occurrenceExpired);
            const prefix = explicit.length > 1 ? '“' + event.title + '”' : '';
            const settings = reminderSettings(request, []);
            const expected = new Set([...settings.leadMinutes, ...(settings.includeAtStart ? [0] : [])]);
            if (!expected.size) {
                if (action.type !== 'update_event')
                    return [];
                if (request.reminderAtStart === false && request.reminderMinutes === undefined)
                    return active.some(job => job.leadMinutes === 0) ? ['日程已保存，微信到点提醒暂时没能核对。'] : ['已关闭微信到点提醒，日程保留。'];
                return active.length ? ['日程已保存，微信提醒暂时没能核对。'] : ['已关闭微信提醒，日程保留。'];
            }
            const available = active.filter(job => job.status === 'pending' && Date.parse(job.dueAt) >= cutoff && expected.has(job.leadMinutes));
            const recurring = action.type === 'create_recurring_event', planned = reminderStartAt(event.start, timezone);
            const occurrence = recurring && available.length ? Math.min(...available.map(reminderJobStartAt)) : planned;
            const confirmed = available.filter(job => reminderJobStartAt(job) === occurrence);
            const missing = [...expected].filter(lead => !confirmed.some(job => job.leadMinutes === lead));
            const elapsed = missing.filter(lead => occurrence - lead * 60_000 < cutoff).length;
            if (!confirmed.length) {
                if (!recurring && missing.length === elapsed)
                    return [prefix + '日程已保存，这次的提醒时间已过。'];
                return [prefix + '日程已保存，微信提醒时间暂时没能核对。'];
            }
            const times = formatReminderTimes(confirmed, now, timezone);
            const summary = prefix ? prefix + '的微信提醒设在' + times + '。' : '我会在' + times + '微信提醒你。';
            const rest = elapsed ? '这次的提前提醒时间已过。' : '';
            return [summary + rest + (missing.length > elapsed ? '其余微信提醒时间暂时没能核对。' : '')];
        });
        return lines.join('\n') || undefined;
    }
    catch {
        return '日程已保存，微信提醒时间暂时没能核对。';
    }
}
