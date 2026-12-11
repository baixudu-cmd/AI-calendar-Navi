// 复制始终读取唯一原场次，再把目标副本交给原新建流程。这里不提供修改、邀请或提醒操作。
import type { CalendarAdapter } from '../calendar/action-executor.js';
import type { FeishuCalendarEvent, ListEventsInput } from '../calendar/feishu/types.js';
import type { CalendarAction, EventDraft } from '../contract/index.js';
import type { CopyClock } from '../contract/copy-date.js';
import type { CalendarCopyIntent } from '../contract/calendar-copy.js';
import type { ShortTermStateStore } from '../state/index.js';
import { parseEventStart } from './event-query.js';
import { calendarEventInterval } from '../calendar/time-interval.js';
import { copyDayOffset, copyLocalClock, copyWeekday } from '../contract/copy-date.js';
import { normalizeDecision } from '../contract/index.js';
import { copyCandidateLine } from '../contract/calendar-copy.js';

export type CopyResult = { ok: false; actionType: string; reply: string; awaitingChoice?: true } | { ok: true; action: Extract<CalendarAction, { type: 'create_event' }> };
export type CopyInput = CopyClock & { state: ShortTermStateStore; calendar: CalendarAdapter };
export type CalendarEventKind = NonNullable<FeishuCalendarEvent['eventKind']>;

const eventKinds = ['meeting','appointment','personal'];
const namedMeeting = /\bmeeting(?:\s+(?:with|at)\b.*)?$|(?:会议|例会)$/iu;
const namedAppointment = /\bappointment(?:\s+(?:with|at)\b.*)?$|预约$/iu;

const recentDays = 7;
const referencedAge = 15 * 60_000;

// 原场次与目标冲突共用完整性要求，接受合并来源的完整结果。
export function completeCopyRead(calendar: CalendarAdapter, message = '日历还没读全，副本尚未创建。') {
    return {...calendar, async listEvents(query: ListEventsInput) {
        const read = await calendar.listEvents(query);
        if (read?.ok && read.complete === true && read.partial !== true && Array.isArray(read.data)) return read;
        return {ok:false as const, code:'invalid_response' as const, message};
    }};
}

// 把原始时间投到新日期，跨午夜时保留结束与开始相隔的日数。
function copyDraft(original: FeishuCalendarEvent, destination: string): EventDraft | undefined {
    const start = parseEventStart(original.start), end = parseEventStart(original.end);
    if (!original.end || !start.date || !start.startTime || !end.date || !end.startTime || !calendarEventInterval(original) ||
        !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::00)?$/u.test(original.start) ||
        !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::00)?$/u.test(original.end)) return;
    const days = (Date.parse(end.date) - Date.parse(start.date)) / 86400000;
    return {title:original.title,date:destination,startTime:start.startTime,endTime:end.startTime,
        ...(days > 0 ? {endDate:copyDayOffset(destination,days)} : {}),
        ...(typeof original.location === 'string' && original.location ? {location:original.location} : {}),
        reminderMinutes:0};
}

// 优先采用日历的类型。部分供应商只给标题，此时只认标题明确写出的类别。
export function copySourceKind(event: FeishuCalendarEvent): CalendarEventKind | undefined {
    if (event.eventKind && eventKinds.includes(event.eventKind)) return event.eventKind;
    if (namedMeeting.test(event.title)) return 'meeting';
    if (namedAppointment.test(event.title)) return 'appointment';
}

// 类型不明的原记录保留为候选，不能当作同类或擅自排除。
function timedCopyCandidates(events: readonly FeishuCalendarEvent[], category?: CalendarEventKind | 'event') {
    return category === 'event' ? events : events.filter(event=>{
        const kind = copySourceKind(event);
        return kind === category || !kind;
    });
}

// 候选说明只用实际读取的标题和时间，不给未选场次授予写入权限。
function timedCopyQuestion(events: readonly FeishuCalendarEvent[]) {
    if (!events.length) return '这个时段没有找到相符的日程。你记得原日程叫什么吗？';
    const listed = events.slice(0,5).map(copyCandidateLine);
    const duplicateTitle = new Set(events.map(event=>event.title.toLowerCase())).size !== events.length;
    return `我查到这些安排：\n${listed.join('\n')}\n你想复制哪一场？${duplicateTitle ? '有重名，回复对应的一整行就行。' : '发我日程名称就行。'}`;
}

// 以用户当地这一周为基准，取下周和原场次相同的星期。
function nextWeekCopyDate(today: string, sourceDate: string) {
    return copyDayOffset(today,7-copyWeekday(today)+copyWeekday(sourceDate));
}

// 对话只提供待核对的编号。上一轮读到多条、跨来源不完整或已经过期都不能代选。
export function previousCopyProof(input: Pick<CopyInput, 'now' | 'state'>) {
    const last = input.state.snapshot().conversation_context?.turns?.at(-1);
    const age = Date.parse(input.now || '')-Date.parse(last?.time || '');
    if (last?.status !== 'complete' || !(age >= 0 && age < referencedAge)) return undefined;
    const reads = (last.queries || []).filter(read=>read.purpose==='answer');
    const ids = new Set(last.activeEventIds?.length ? last.activeEventIds : reads.flatMap(read=>read.eventIds));
    if (ids.size !== 1 || !last.activeEventIds?.length && reads.some(read=>!read.ok || !read.complete)) return undefined;
    return last.facts?.find(fact=>ids.has(fact.id) && typeof fact.end==='string');
}

// 结束时间必须来自日历；忽略仍在进行及日后的安排，同一结束时间予以消歧。
function latestEnded(events: readonly FeishuCalendarEvent[], category: CalendarEventKind | 'event' | undefined, clock: {date: string;time: string}) {
    const cutoff = `${clock.date} ${clock.time}`;
    const possible = timedCopyCandidates(events.filter(event=>event.start<=cutoff),category);
    if (possible.some(event=>!event.end)) return undefined;
    const endOf = ({end = ''}: FeishuCalendarEvent) => end.length === 10 ? end + ' 00:00:00' : end.length === 16 ? end + ':00' : end;
    const ended = possible.filter(event=>endOf(event)<=cutoff).sort((a,b)=>endOf(b).localeCompare(endOf(a)));
    return ended.length ? ended.filter(event=>endOf(event)===endOf(ended[0])) : [];
}

// 对指代回读时核对相同标识、标题、起止，原记录发生变化需要用户重新确认。
export function matchesCopyProof(event: FeishuCalendarEvent, proof: Pick<FeishuCalendarEvent, 'id'|'title'|'start'|'end'>) {
    return (['id','title','start','end'] as const).every(key=>event[key]===proof[key]);
}

// 时间段边界与现有日历目标搜索一致。
function inCopyWindow(clock: string | undefined, window: string) {
    if (!clock) return false;
    const hour = Number(clock.slice(0,2));
    return window==='morning' ? hour>=5 && hour<12 : window==='afternoon' ? hour>=12 && hour<18 : hour>=18;
}

// 未给原日期时，只在按业务时区计算的有限窗口中找同名项，时间相近也不替用户选。
export async function prepareCalendarCopy(copy: CalendarCopyIntent, input: CopyInput): Promise<CopyResult> {
    const hold = (actionType: string, reply: string) => ({ok:false as const, actionType, reply});
    const choose = (events: readonly FeishuCalendarEvent[]) => ({...hold('copy_needs_source',timedCopyQuestion(events)),awaitingChoice:true as const});
    if (copy.blocked)
        return hold('copy_blocked','这项复制有额外条件。我先把原日程留着，条件满足后你可以单独交代要复制的场次。');
    if (copy.needsSource || !copy.source)
        return hold('copy_needs_source','要复制哪场？发我原日程的名称，或者名称加原来的日期。');
    if (!copy.destination && !copy.nextWeekSameTime)
        return hold('copy_needs_destination', '要把这场复制到哪一天？我会沿用原来的时间。');
    const clock = copyLocalClock(input), today = clock?.date;
    if (!today) return hold('copy_needs_source','现在没法确认日历时区，我先保留原日程。');
    const {title,timeWindow,category,startTime,date,previous,recentEnded,candidateOnly}=copy.source;
    const proof = previous ? previousCopyProof(input) : copy.source.verified;
    if (previous && !proof) return hold('copy_needs_source','刚才还没确认是哪场。发我原日程的名称和日期，我再复制。');
    const singleDay = date || proof?.start.slice(0,10);
    const first = copyDayOffset(today, recentEnded ? -recentDays : -14);
    const last = copyDayOffset(today, recentEnded ? 0 : 14);
    if (!first || !last) return hold('copy_needs_source', '原日程的日期范围还无法核对。');
    const query = singleDay ? {date:singleDay} : {range:{startDate:first, endDate:last}};
    let lookup;
    try { lookup = await completeCopyRead(input.calendar).listEvents(query); }
    catch { return hold('copy_needs_source','我暂时没能完整读到原日程，还没创建副本。'); }
    if (!lookup.ok || lookup.data.some(event=>!event?.id || typeof event.title !== 'string' || !calendarEventInterval(event)) ||
        new Set(lookup.data.map(event=>event.id)).size !== lookup.data.length)
        return hold('copy_needs_source','我暂时没能完整读到原日程，还没创建副本。');
    const fold = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ');
    const rows = lookup.data.filter(event=>!['cancelled','canceled'].includes(event.status || ''));
    const sourceRows = rows.filter(event=>{
        const start = event.start.slice(0,10);
        return !singleDay ? start >= first && start <= last : singleDay===start;
    });
    const recentRows = recentEnded ? rows.filter(event=>(event.end ?? event.start).slice(0,10) >= first) : [];
    const matches = proof ? sourceRows.filter(event=>matchesCopyProof(event,proof)) : recentEnded ? latestEnded(recentRows,category,clock) :
        timeWindow ? timedCopyCandidates(sourceRows.filter(event=>inCopyWindow(parseEventStart(event.start).startTime,timeWindow)),category) :
            sourceRows.filter(event=>fold(event.title)===fold(title || '') && (!startTime || parseEventStart(event.start).startTime===startTime));
    if (!matches) return hold('copy_needs_source','原日程的结束时间没读全，暂时没法确认最近结束的是哪场。');
    if (proof && !matches.length) return hold('copy_needs_source','上次确认的日程已经变化或不在日历里，我还没复制。');
    if (candidateOnly && !proof)
        return matches.length ? choose(matches) : hold('copy_needs_source',timedCopyQuestion(matches));
    if ((timeWindow || recentEnded) && (matches.length!==1 || category!=='event' && copySourceKind(matches[0])!==category))
        return matches.length ? choose(matches) : hold('copy_needs_source',timedCopyQuestion(matches));
    if (matches.length !== 1)
        return matches.length ? choose(matches) :
            hold('copy_needs_source','这段时间没找到同名日程。发我完整名称和原来的日期，我再核对。');
    const [original] = matches;
    const sourceStart = parseEventStart(original.start), sourceDate = sourceStart.date;
    const destination = copy.nextWeekSameTime && sourceDate ? nextWeekCopyDate(today,sourceDate) : copy.destination;
    if (sourceDate === destination)
        return hold('copy_needs_source','原日程就在这一天。我先保留它，你想把副本放到哪一天？');
    if (copy.destinationStartTime && copy.destinationStartTime !== sourceStart.startTime)
        return hold('copy_needs_destination',`原日程 ${sourceStart.startTime} 开始。副本要沿用这个时间，还是放在 ${copy.destinationStartTime}？`);
    const event = destination ? copyDraft(original,destination) : undefined;
    const checked = event && normalizeDecision({type:'create_event',event});
    if (!checked?.ok || checked.action.type !== 'create_event')
        return hold('copy_needs_source','原日程的起止时间还无法核对，副本没有创建。');
    return {ok:true,action:checked.action};
}
