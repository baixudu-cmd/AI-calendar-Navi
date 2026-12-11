// 核实可借用的原时段，只生成一个全新日程，不移用原记录的其他字段。
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import type { EventDraft } from '../contract/index.js';
import type { ReuseSlotIntent } from '../contract/reuse-event-slot.js';
import type { CalendarEventKind, CopyInput, CopyResult } from './calendar-copy.js';
import { calendarEventInterval } from '../calendar/time-interval.js';
import { copyDayOffset, copyLocalClock, copyWeekday } from '../contract/copy-date.js';
import { normalizeDecision } from '../contract/index.js';
import { copyCandidateLine } from '../contract/calendar-copy.js';
import { completeCopyRead, copySourceKind, matchesCopyProof, previousCopyProof } from './calendar-copy.js';
import { parseEventStart } from './event-query.js';

const minuteStart=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::00)?$/u;
const dayMs=86_400_000;
const sameName = (a: string, b: string) => a.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ')===b.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ');

function held(actionType: string, reply: string) { return {ok:false as const, actionType, reply}; }

// 最近结束只看用户当日和前一日，不把正在进行或未来记录选成上一场。
function endedRows(rows: readonly FeishuCalendarEvent[], clock: {date: string;time: string}, category?: CalendarEventKind) {
    const cutoff=Date.parse(`${clock.date}T${clock.time}Z`);
    const endOf = (row: FeishuCalendarEvent) => Date.parse(row.end?.replace(' ','T')+(row.end?.includes(' ') ? 'Z':'T00:00:00Z'));
    const past=rows.filter(row=>row.start<=`${clock.date} ${clock.time}` && (!category || !copySourceKind(row) || copySourceKind(row)===category));
    if (past.some(row=>!row.end)) return undefined;
    const ended=past.filter(row=>cutoff-endOf(row)>=0 && cutoff-endOf(row)<=dayMs).sort((a,b)=>endOf(b)-endOf(a));
    return ended.length ? ended.filter(row=>endOf(row)===endOf(ended[0])) : [];
}

// 复用已核实的本地开始和结束，用户只要求开始时刻时沿用正常新建时长。
function createDraft(event: Pick<EventDraft, "title" | "date">, source: FeishuCalendarEvent, startOnly?: boolean): EventDraft | undefined {
    if (!minuteStart.test(source.start) || !minuteStart.test(source.end || '') || !calendarEventInterval(source)) return undefined;
    const begin=parseEventStart(source.start), end=parseEventStart(source.end);
    if (!begin.date || !begin.startTime || !end.date || !end.startTime) return;
    const days = (Date.parse(end.date) - Date.parse(begin.date)) / dayMs;
    return {...event,startTime:begin.startTime,reminderMinutes:0,
        ...(!startOnly && {endTime:end.startTime,...(days>0 && {endDate:copyDayOffset(event.date,days)})})};
}

// 日期范围由来源方式限定；查询失败、缺失源字段、或有多个候选都不提交写入。
export async function prepareReuseEventSlot(intent: ReuseSlotIntent, input: CopyInput): Promise<CopyResult> {
    if (intent.blocked) return held('reuse_slot_held','这个安排还有别的前提，先没写入。');
    if (!intent.event) return held('reuse_slot_needs_details','要新建的日程叫什么、放在哪一天？原来的时间我先帮你保留。');
    if (!intent.source) return held('reuse_slot_needs_source','要沿用哪场日程的时间？发我它的名称和原日期就可以。');
    const clock=copyLocalClock(input), source=intent.source;
    if (!clock || intent.event.date<clock.date) return held('reuse_slot_needs_details','新日期还需要核对，我先没写入。');
    const proof=source.kind==='previous' ? previousCopyProof(input) : undefined;
    if (source.kind==='previous' && !proof) return held('reuse_slot_needs_source','刚才还没确认是哪场。发我名称或原日期，我再核对。');
    const lastMonday=copyDayOffset(clock.date,-7-copyWeekday(clock.date));
    if (!lastMonday) return held('reuse_slot_needs_source', '还没核实原来的日期。');
    const dayBefore = copyDayOffset(clock.date, -1), lastSunday = copyDayOffset(lastMonday, 6);
    if (!dayBefore || !lastSunday) return held('reuse_slot_needs_source', '还没核实原来的日期。');
    const originalDay = proof?.start.slice(0,10) || ('date' in source ? source.date : undefined);
    const query=source.kind==='ended' ? {range:{startDate:dayBefore,endDate:clock.date}} :
        source.kind==='last_week' ? {range:{startDate:lastMonday,endDate:lastSunday}} : {date:originalDay};
    if (!query.date && !query.range) return held('reuse_slot_needs_source', '还没核实原来的日期。');
    let listed;
    try { listed=await completeCopyRead(input.calendar).listEvents(query); }
    catch { return held('reuse_slot_needs_source','我暂时没能完整读到原日程，新安排还没写。'); }
    if (!listed.ok || listed.data.some(row=>typeof row?.id!=='string' || !row.id || typeof row.title!=='string' || !calendarEventInterval(row)) ||
        new Set(listed.data.map(row=>row.id)).size!==listed.data.length)
        return held('reuse_slot_needs_source','我暂时没能完整读到原日程，新安排还没写。');
    const range=query.range || {startDate:query.date,endDate:query.date};
    if (!range.startDate || !range.endDate) return held('reuse_slot_needs_source', '还没核实原来的日期。');
    const {startDate, endDate} = range;
    const rows=listed.data.filter(row=>!['cancelled','canceled'].includes(row.status || '') && row.start.slice(0,10)<=endDate &&
        (source.kind==='ended' ? (row.end || row.start).slice(0,10) : row.start.slice(0,10))>=startDate);
    const matches=proof ? rows.filter(row=>matchesCopyProof(row,proof)) : source.kind==='ended' ? endedRows(rows,clock,source.category) :
        rows.filter(row=>sameName(row.title,'title' in source ? source.title || '' : ''));
    if (!matches?.length)
        return held('reuse_slot_needs_source','我还没核实原来的时段。可以发原日程的日期和完整名称，我再查一次。');
    if (matches.length!==1 || source.category && copySourceKind(matches[0])!==source.category)
        return held('reuse_slot_needs_source','查到这些安排，你想沿用哪一场？\n'+matches.slice(0,5).map(copyCandidateLine).join('\n'));
    const event=createDraft(intent.event,matches[0],intent.startOnly);
    const checked=event && normalizeDecision({type:'create_event',event});
    if (!checked?.ok || checked.action.type!=='create_event')
        return held('reuse_slot_needs_source','原日程的起止时刻还没核实，新安排先没写入。');
    return {ok:true,action:checked.action};
}
