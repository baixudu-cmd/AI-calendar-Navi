import { settleContinuationOutcome } from '../state/continuation-outcome.js';
import { calendarEventInterval } from '../calendar/time-interval.js';
import { lastEventStateFromCalendarEvent, briefingItemStateFromCalendarEvent } from '../state/calendar-event.js';
import { synchronizeCalendarWrite } from './post-write.js';
import { finishCreateReceipt } from './create-receipt.js';
import { DEFAULT_WECHAT_REMINDER_LEAD_MINUTES } from '../wechat-reminder/index.js';
// 时刻比较使用日历刻度，明确要求开始、结束及地点，不依赖本机时区。
export function matchesCreateIntent(draft, event) {
    const expected = calendarEventInterval({ start: `${draft.date} ${draft.startTime}`, end: draft.endTime ? `${draft.endDate || draft.date} ${draft.endTime}` : undefined }), actual = event.end && calendarEventInterval(event);
    return !!expected && !!actual && !!event.id && event.title === draft.title && expected.startMinute === actual.startMinute && expected.endMinute === actual.endMinute && (!draft.location || draft.location === (event.location || ''));
}
// 读取必须是完整列表；非法列表、失败和歧义保留未知，不会自动重发。
export async function recoverCreateReceipt(input, receipt, requestId) {
    const recovery = receipt.createRecovery;
    const unresolved = () => ({ ok: false, calendarChanged: true, reply: '我已尝试只读核对，但还无法确认上次创建的结果。我保留了记录，没有重复创建。', actionType: 'rejected', requestId });
    if (!recovery || receipt.status === 'complete')
        return unresolved();
    let warning = [...new Set(recovery.items.flatMap(item => item.postWriteWarning ? [item.postWriteWarning] : []))].join('\n');
    const usedIds = new Set(recovery.items.flatMap(item => item.confirmed ? [item.confirmed.id] : []));
    for (const item of recovery.items) {
        if (!item.attempted || item.confirmed)
            continue;
        try {
            const end = calendarEventInterval({ start: `${item.event.date} ${item.event.startTime}`, end: item.event.endTime ? `${item.event.endDate || item.event.date} ${item.event.endTime}` : undefined });
            if (!end)
                continue;
            const endDate = new Date((end.endMinute - 1 / 60000) * 60000).toISOString().slice(0, 10);
            const listed = await input.calendar.listEvents(endDate === item.event.date ? { date: item.event.date } : { range: { startDate: item.event.date, endDate } });
            if (!listed.ok || !Array.isArray(listed.data) || listed.data.some(event => !event || typeof event.id !== 'string' || !event.id || typeof event.title !== 'string' || !event.end || !calendarEventInterval(event)) || listed.complete === false || listed.partial === true)
                continue;
            const matches = listed.data.filter(event => !recovery.baselineIds.includes(event.id) && !usedIds.has(event.id) && matchesCreateIntent(item.event, event));
            if (matches.length !== 1)
                continue;
            item.confirmed = structuredClone(matches[0]);
            usedIds.add(matches[0].id);
        }
        catch { /* 读取失败保留原记录，后续请求可以再次核对。 */ }
    }
    const confirmed = recovery.items.filter(item => item.confirmed);
    for (const item of confirmed) {
        const event = item.confirmed;
        input.state.update({ last_event: lastEventStateFromCalendarEvent(event) });
        warning += await synchronizeCalendarWrite({ action: { type: 'create_event', event: item.event }, data: event, state: input.state, seedStore: input.seedStore, wechatReminderStore: input.wechatReminderStore, now: input.now, timezone: input.timezone, defaultLeads: recovery.defaultReminderLeadMinutes || input.defaultWechatReminderLeadMinutes || DEFAULT_WECHAT_REMINDER_LEAD_MINUTES });
    }
    if (confirmed.length) {
        const numbered = confirmed.map((item, i) => briefingItemStateFromCalendarEvent(item.confirmed, i + 1));
        input.state.update({ recent_event_items: numbered, briefing_items: numbered });
    }
    const attempted = recovery.items.filter(item => item.attempted), complete = attempted.length > 0 && attempted.every(item => item.confirmed);
    input.state.update({ turn_receipts: (input.state.snapshot().turn_receipts || []).map(item => item.id === receipt.id ? { ...item, createRecovery: recovery } : item) });
    const unexecuted = recovery.items.filter(item => !item.attempted).length;
    // 全部已核对的创建和其原追问一起保存；未提交后项或未知结果不能一并抹掉。
    if (complete && unexecuted === 0)
        settleContinuationOutcome(input.state, receipt.continuationId, { ok: true, calendarChanged: true, actionType: 'create_recovered' });
    await finishCreateReceipt(input, { id: receipt.id }, complete ? 'complete' : 'uncertain');
    if (!complete && !confirmed.length)
        return unresolved();
    const descriptions = confirmed.map(item => `“${item.confirmed.title}”（${item.confirmed.start}—${item.confirmed.end}）`);
    const pending = attempted.filter(item => !item.confirmed).length;
    return { ok: complete && unexecuted === 0, calendarChanged: true, actionType: complete ? 'create_recovered' : 'rejected', requestId, reply: `我查到了${descriptions.join('、')}，已确认创建。${pending ? `另有${pending}项仍待核对，没有重复创建。` : ''}${unexecuted ? `还有${unexecuted}项当时没有提交，本次没有补写。` : ''}${warning}`, ...(warning ? { postWriteWarning: warning } : {}), createdEvents: confirmed.map(item => ({ eventId: item.confirmed.id, title: item.confirmed.title, date: item.confirmed.start.slice(0, 10), startTime: item.confirmed.start.slice(11, 16) })) };
}
