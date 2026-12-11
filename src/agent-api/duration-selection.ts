import { endConstraints, endMovement, displayRequest, durationActionSource, durationTitleKind, unchangedClause, exactReplacementName, replacementInstruction, wholeEventSubject } from './duration-evidence.js';
import { likelyDuration, type DurationSelector } from '../contract/duration-tool.js';
import type { CalendarAdapter } from '../calendar/action-executor.js';
import type { CalendarAction, EventDraft, EventQuery, UpdateEventReference } from '../contract/index.js';
import type { FeishuCalendarEvent, FeishuResult } from '../calendar/feishu/types.js';
import type { ContextEventCandidate, TimeAdjustment } from '../state/business-resolution.js';
import type { ShortTermState, ShortTermStateStore } from '../state/index.js';
import type { DurationHold } from './duration-continuation.js';
// 日程时长比较根据当前账号的实际场次筛选，查询和改期共用相同的范围、分类和时长计算。
import { participantFacts } from '../calendar/participant-facts.js';
import { instant, localTime } from '../calendar/zoned-time.js';
import { copyDayOffset, copyLocalClock, copyWeekday, readCopyDate, type CopyClock } from '../contract/copy-date.js';
import { contextCandidate, recordBusinessResolution } from '../state/business-resolution.js';
import { briefingItemStateFromCalendarEvent } from '../state/calendar-event.js';
import { hasStartTimeEvidence } from '../tool-contract/time-evidence.js';
import { copySourceKind } from './calendar-copy.js';
import { shiftFromSource, zhDirection } from './update-shift-source.js';

export type DurationChoice = { stale?: true; candidates?: readonly ContextEventCandidate[]; chosen?: ContextEventCandidate };
type DurationClock = CopyClock & { state?: ShortTermStateStore };
type DurationModel = { type?: CalendarAction['type']; patch?: Partial<EventDraft>; selector?: DurationSelector; target?: unknown };
type EndMovement = NonNullable<ReturnType<typeof endMovement>>;
type DurationSelection = {
    held?: never;
    query: EventQuery; edit: boolean; category: DurationSelector['category'];
    order?: 'min' | 'max'; period?: string; participant?: string; title?: string; location?: string;
    exactTitle?: string; titleOnly?: boolean; probe?: boolean; patch?: Partial<EventDraft>;
    adjustment?: TimeAdjustment; selection?: DurationChoice; ends?: EndMovement[];
};
type DurationRequest = DurationSelection | { held: string; edit: boolean; patch?: never; participant?: never; selection?: never };
type DurationChange = { base: string; evidence?: string; patch: Partial<EventDraft>; adjustment?: TimeAdjustment };
type RankedEvent = FeishuCalendarEvent & { end: string };
type RankedResult = {held: string} | {events: RankedEvent[]; duration?: number};

const orderWord = /最长|最久|最短|(?:耗时|花(?:的)?时间|用(?:的)?时间|占(?:用)?(?:的)?时间)最(?:多|少)|\b(?:longest|shortest)\b/giu;
const categoryWord = /会议|开会|例会|会(?!员)|日程|安排|活动|\b(?:meetings?|calls?|events?|appointments?|sessions?|calendar entr(?:y|ies))\b/giu;
const singleDate = /\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|今天|明天|后天|昨天|(?:下下|上|下|本|这)?(?:周|星期|礼拜)[一二三四五六日天]|(?:本|这|上|下)周|\b(?:(?:this|next|last) week|(?:(?:this|next|last) )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow|yesterday)\b/giu;
const periods = /上午|早上|下午|晚上|\b(?:morning|afternoon|evening)\b/giu;
const uncertainty = '我没能核实所有候选的类型或起止时间，还不能确定哪场符合。';
const unsupported = '你想比较哪一天、哪类日程？我还没能核实你说的筛选条件。';
const speak = /(?:开(?:得|的)|持续(?:的)?|耗了|花了|总共|大概|到底|分别|之中|那(?:一)?[场个次项条]?|请(?:问|你)?|麻烦(?:你)?|帮我|给我|我想知道|我想看看|查(?:一下|查)?|看(?:一下|看)?|告诉我|帮忙|能不能|能否|能|把|将|哪(?:一)?[个场次项条]|哪场|什么|几[点时]|什么时候|有多长|多长时间|多久|开始|结束|占用|占了|占|用时|时长|时间|耗时|持续|的|我(?:的)?|我们|那(?:一)?[场个次项条]|这(?:一)?[场个次项条]|一[场个次项条]|了|是|里(?:面)?|中|啊|呀|吧|吗|呢)|\b(?:please|me|just|you|check|look|up|happens|happened|actually|exactly|among|out|all|can|could|would|you|tell|show|check|find|identify|which|what|when|how|long|is|was|are|does|did|do|my|our|the|i|have|has|of|on|for|in|at|one|take|last|start|end|takes|lasts|took|calendar|by|time|duration|scheduled|it|s)\b|[\s,，。.!！?？'’]/giu;
const noEdit = /先不|不(?:要|用|必|想|能|可以)|无需|先别|别(?:动|改|挪|调|把|将|移|顺延|提前|延后|推迟)|只(?:查|看|问|需知道)|假(?:如|设)|要是|会怎样|会怎么样|会如何|如果|除非|倘若|don['’]?t|do not|hold off|just (?:tell|check|show)|read[- ]only|what would|hypothetically|unless|\bif\b/iu;
const modify = new RegExp(zhDirection+'|'+/(?:移|挪|改|调整?)(?:到|至|成|为)|\b(?:move|shift|push|reschedule|postpone|delay|advance)\b/.source,'iu');
const relativeMove = new RegExp('(?:'+zhDirection+'|'+/\b(?:back|earlier|later|by)\s+/.source+').+$','iu');
const clockTime = /^(?:(?:凌晨|清晨|上午|早上|中午|下午|晚上|傍晚)?\s*(?:\d{1,2}:\d{2}|(?:\d{1,2}|[零一二两三四五六七八九十]+)点(?:半|一刻|三刻|(?:\d{1,2}|[零一二两三四五六七八九十]+)分?)?)|\d{1,2}(?::\d{2})?\s*(?:am|pm))$/iu;

// 末尾只要求核实可行性时先列出候选，不把询问当作同意写入。
const feasibility=/[,。;]\s*(?:(?:先|请|麻烦你?|帮我|你|再)\s*){0,4}(?:看(?:一下|看|下)?|查(?:一下|查|下)?|核实(?:一下)?|确认(?:一下)?)\s*(?:能不能|能否|可不可以|是否可以)(?:这样)?(?:改|调整|挪|办|安排|改期|操作)?(?:吗|呢)?[。.!？?！]*$/u;

// 日期从用户的时区换算。只允许一个日期或一周，原话带有其他范围条件时不扩大读取。
function queryRange(token: string | undefined, clock: CopyClock, context?: ShortTermState['conversation_context']): EventQuery | undefined {
    if (!token) {
        const scope = context?.discussion?.range;
        const last = context?.turns?.at(-1);
        const age = Date.parse(clock.now || '') - Date.parse(last?.time || '');
        return scope && age >= 0 && age < 20 * 60000 && last?.queries?.some(item => item.ok && item.complete && item.purpose === 'answer') ?
            {range:scope} : undefined;
    }
    const week = /^(本周|这周|下周|上周|this week|next week|last week)$/u.test(token);
    if (!week) {
        const date = readCopyDate(token, clock);
        return date ? {date} : undefined;
    }
    const today = copyLocalClock(clock)?.date;
    if (!today) return;
    const offset = /下|next/u.test(token) ? 7 : /上|last/u.test(token) ? -7 : 0;
    const startDate = copyDayOffset(today, offset - copyWeekday(today));
    const endDate = startDate && copyDayOffset(startDate, 6);
    if (startDate && endDate) return {range:{startDate,endDate}};
}

// 只接收完整的改期分句，剩余人名、地点、否定或其他操作不能在清理语气词时消失。
function updateClause(text: string, modelAction: DurationModel | undefined, clock: CopyClock, endFollows = false): DurationChange | undefined {
    text=durationActionSource(text);
    const moves=[...text.matchAll(new RegExp(modify.source,'giu'))];
    if (moves.length>1) return;
    const absolute = /(?:(?:改|调整?)[到为至成]|[挪移][到至]|\bto\s+)\s*(.+)$/iu.exec(text);
    if (absolute) {
        const base=wholeEventSubject(text.slice(0,absolute.index),endFollows);
        if (base===undefined) return;
        let value = absolute[1].trim().replace(/(?:开始|开场|开会)$/u,'').trim();
        const dates = [...value.matchAll(singleDate)];
        if (dates.length > 1) return;
        if (dates.length) value = value.replace(dates[0][0], '').trim().replace(/^at\s+/u,'');
        else value=value.replace(/^(?:当天|同一天|当日)\s*/u,'');
        const date = dates.length && readCopyDate(dates[0][0], clock);
        const english = /^(\d{1,2})(?::([0-5]\d))?\s*(am|pm)$/u.exec(value);
        const literal = english && +english[1]>=1 && +english[1]<=12 ?
            String(+english[1]%12+(english[3]==='pm'?12:0)).padStart(2,'0')+':'+(english[2]||'00') : undefined;
        const time = literal || modelAction?.patch?.startTime;
        if (literal && modelAction?.patch?.startTime && literal!==modelAction.patch.startTime) return;
        if ((!dates.length || date) && time && clockTime.test(value) &&
            (literal || hasStartTimeEvidence({startTime:time,startTimeEvidence:value},text)))
            return {base,evidence:value, patch:{startTime:time,...(date && {date})}};
        return;
    }
    const relative=relativeMove.exec(text);
    const verb = text.match(/\b(?:move|shift|push|reschedule|postpone|delay|advance)\b/iu)?.[0];
    const minutes = relative && shiftFromSource(relative[0].trim(), verb);
    if (relative && typeof minutes === 'number' && Number.isInteger(minutes) && Math.abs(minutes) <= 1440) {
        const base=wholeEventSubject(text.slice(0,relative.index),endFollows);
        if (base!==undefined) return {base, patch:{}, adjustment:{kind:'shift',minutes}};
    }
}

// 仅当一句话只含一个可核实的比较条件时才接管。动作来源与时间片段分别核对。
export function durationRequest(source: string, input: DurationClock, modelAction?: DurationModel): DurationRequest | undefined {
    const request=parseDurationRequest(source,input,modelAction);
    return request && 'patch' in request && request.patch ? requireCompatibleEnds(request,source) : request;
}

// 相对位移可以直接核对，明确的新钟点需等到选定原场次后才能核实实际移动方向。
function requireCompatibleEnds(request: DurationSelection, source: string): DurationRequest {
    const ends=endConstraints(source);
    if (!ends.length) return request;
    if (request.adjustment && !matchesMovement(ends,request.adjustment.minutes))
        return {edit:true,held:'开始和结束时间的改法不一致。你想整场挪动，还是只改结束时间？'};
    return {...request,ends};
}

// 只接受同向、同量的平移，未给出的幅度不凭空补作另一项操作。
function matchesMovement(ends: readonly EndMovement[], delta: number): boolean {
    return ends.every(({sign,minutes})=>(!sign || Math.sign(delta)===sign) && (minutes===undefined || minutes===delta));
}

// 先判断来源和筛选条件，再交给统一的起止校验。
function parseDurationRequest(source: string, input: DurationClock, modelAction?: DurationModel): DurationRequest | undefined {
    if (modelAction?.type==='calendar_duration_selection' && modelAction.selector) {
        const structured = groundedDurationSelector(source,input,modelAction.selector);
        if (structured) return structured;
    }
    const original=source.normalize('NFKC').toLowerCase();
    const display = modify.test(original) ? undefined : displayRequest(original);
    const text = durationActionSource(display?.subject || original);
    const orders = [...text.matchAll(orderWord)];
    const last = input.state?.snapshot().conversation_context?.turns?.at(-1);
    const follow = last?.actionType==='duration_comparison' && last.status==='complete' && Date.parse(input.now || '')-Date.parse(last.time || '')<20*60000 && Date.parse(input.now || '')>=Date.parse(last.time || '');
    if (orders.length !== 1 || !follow && ![...text.matchAll(categoryWord)].length ||
        /[“”「」"\n;；]|(?:然后|另外|顺便|同时|并且)|\b(?:and then|also)\b/iu.test(text)) return;
    const edit = modify.test(text);
    const positive = edit && !noEdit.test(text);
    if (edit && !positive) return {held:'我先保留原时间。',edit:false};
    const change = edit && updateClause(text,modelAction,input,endConstraints(original).length>0);
    if (edit && !change) return {held:unsupported,edit:positive};
    let subject = (change ? change.base : text).replace(/\b(?:move|shift|push|reschedule|postpone|delay|advance)\b/giu,'');
    const dates = [...subject.matchAll(singleDate)], period = [...subject.matchAll(periods)];
    if (dates.length > 1 || period.length > 1) return {held:unsupported,edit:positive};
    const previousQuery = follow && last.queries?.findLast(item=>item.ok && item.complete && item.purpose==='support')?.query;
    const query = !dates.length && previousQuery || queryRange(dates[0]?.[0],input,input.state?.snapshot().conversation_context);
    if (!query) return {held:'你想查哪一天或哪一周的安排？',edit:positive};
    subject = subject.replace(singleDate,' ').replace(periods,' ').replace(orderWord,' ');
    // 人名只承接明确的“和谁/with whom”，用户额外指定的地点与主题单独保留。
    const person = /(?:和|跟|与)\s*([\p{L}\p{N}· -]{1,45}?)\s*(?=一起|开(?:的|过的|会)|的|[，,]|\s*$)|\bwith\s+([\p{L}\p{N}'’.-]+(?:\s+[\p{L}\p{N}'’.-]+){0,5}?)(?=\s+(?:meetings?|events?|appointments?)\b|\s*[,?？.!]?\s*$)/iu.exec(subject);
    const participant = person ? (person[1] || person[2]).trim().replace(/^(?:my|our)\s+/u,'') : undefined;
    if (person) subject = subject.replace(person[0],' ').replace(/一起|开(?:的|过的)/gu,'');
    let kinds: DurationSelector['category'][] = [...subject.matchAll(categoryWord)].map(match => /会|meeting|call/iu.test(match[0])?'meeting':/appointment/iu.test(match[0])?'appointment':'all');
    if (!kinds.length && follow) {
        const previousKinds=[...last.text.matchAll(categoryWord)];
        kinds=previousKinds.map(match=>/会|meeting|call/iu.test(match[0])?'meeting':/appointment/iu.test(match[0])?'appointment':'all');
        // 上一句还限定了参加人或时段时，简略比较必须完整继承原筛选条件。
        if (/和|跟|与|\bwith\b/iu.test(last.text) || last.text.match(periods)) return {held:unsupported,edit:positive};
    }
    const guessed = modelAction?.target as UpdateEventReference | undefined;
    const target = guessed?.kind === 'event_query' ? guessed : undefined;
    const residual = subject.replace(categoryWord,' ').replace(speak,'').trim();
    let title, location;
    if (residual) {
        const value = residual.toLowerCase();
        if (target?.location && value.replace(/^(?:在|位于|at\s+|in\s+)/u,'')===target.location.toLowerCase()) location=target.location;
        else if (target?.title && value===target.title.toLowerCase() && !/(?:不|别|没|无|除|not|except|unless)/iu.test(value)) title=target.title;
        else return {held:unsupported,edit:positive};
    }
    if (!kinds.length || new Set(kinds).size !== 1) return {held:unsupported,edit:positive};
    return {query,edit:positive,participant,title,location,titleOnly:display?.titleOnly,order:/短|最少|shortest/u.test(orders[0][0])?'min':'max', category:kinds[0], period:period[0]?.[0],
        ...(change && {patch:change.patch,adjustment:change.adjustment})};
}

// 模型识别口语的意思，服务端重新绑定原文里的日期、参加人和改动，模型不能指定胜出场次。
function groundedDurationSelector(source: string, input: DurationClock, selector: DurationSelector): DurationRequest | undefined {
    const raw=source.normalize('NFKC').toLowerCase().trim(), probe=feasibility.test(raw);
    const display = selector.operation === 'read' && !modify.test(raw) ? displayRequest(raw) : undefined;
    const text=durationActionSource(display?.subject || raw.replace(feasibility,'')), literal=(value: string | undefined)=>value?.normalize('NFKC').toLowerCase().trim();
    const orderText=literal(selector.orderText);
    if (!orderText || !text.includes(orderText) || !likelyDuration(text)) return;
    const edit=selector.operation!=='read';
    const explicitlyReadOnly=noEdit.test(text);
    // 原话中的改期意图决定是否保留未核实的条件，错误的只读选择不能给下一轮留下任意改期入口。
    const sourceEdit=modify.test(text) && !explicitlyReadOnly;
    const hold = (reply: string) => ({held:reply,edit:sourceEdit&&!probe});
    const min=/最短|最少|最小|shortest|least/iu, max=/最长|最久|最多|最大|最耗|最费|最占|longest|most/iu;
    if (selector.order==='longest'&&min.test(text)||selector.order==='shortest'&&max.test(text))
        return hold('你要比较用时最多还是最少的那一场？');
    if ([selector.dayText,selector.throughText,selector.participant,selector.location,selector.titleContains,selector.extraConstraint,selector.changeText]
        .some(value=>value&&!raw.includes(literal(value) || ''))) return hold('有一项筛选条件没能核实。你想用什么条件选这场？');
    const constraint=literal(selector.extraConstraint)?.replace(/[。.!！?？]+$/u,'').trim();
    if (selector.extraConstraint && !(edit && (unchangedClause(constraint || '') || endMovement(constraint || '') && endConstraints(raw).length)) &&
        !(constraint && display?.clause === constraint)) return hold('我还不能从日历核实“'+selector.extraConstraint+'”这个条件。');
    const changeText=literal(selector.changeText);
    let change;
    if (edit) {
        if (!sourceEdit) return hold('我先保留原时间。');
        // 先解析整句，再比对模型摘录。不可借短摘录抹去其他条件、时段或第二个动作。
        const follows=endConstraints(raw).length>0;
        change=updateClause(text,{patch:{startTime:selector.newTime}},input,follows);
        const spoken = durationActionSource((changeText || '').replace(feasibility,''));
        if (change && selector.operation==='shift' && !change.adjustment) change=undefined;
        if (change?.adjustment) {
            const verb=text.match(/\b(?:move|shift|push|reschedule|postpone|delay|advance)\b/iu)?.[0];
            const amount=shiftFromSource(spoken,verb) ?? updateClause(spoken,undefined,input,follows)?.adjustment?.minutes;
            if (amount!==change.adjustment.minutes || selector.operation!=='shift') change=undefined;
        } else if (change?.evidence && !spoken.includes(change.evidence)) change=undefined;
        if (!change) return hold('我还没核实新时间。你想把这场改到几点？');
    } else if (sourceEdit) return hold('我还没核实要改的那一场，先保留原时间。');
    const dateSource=change ? change.base : text;
    const spokenDates=[...dateSource.matchAll(singleDate)].map(item=>item[0]);
    const from=literal(selector.dayText),through=literal(selector.throughText);
    if (spokenDates.some(date=>!from?.includes(date)&&!through?.includes(date)))
        return hold('我还不能确定你要比较哪段日期。');
    let query=queryRange(from,input,input.state?.snapshot().conversation_context);
    if (through) {
        const end=queryRange(through,input);
        if (!query || !('date' in query) || !end || !('date' in end) || query.date>end.date || (Date.parse(end.date)-Date.parse(query.date))/86400000>30)
            return hold('你要比较从哪天到哪天的日程？');
        query={range:{startDate:query.date,endDate:end.date}};
    }
    if (!query) return hold('你想查哪一天或哪一周的安排？');
    const periodsFound=[...dateSource.matchAll(periods)].map(item=>/上午|早上|morning/u.test(item[0])?'morning':/下午|afternoon/u.test(item[0])?'afternoon':'evening');
    if (periodsFound.some(value=>value!==selector.period) || selector.period&&!periodsFound.includes(selector.period))
        return hold('你想比整天的日程，还是只比一个时段？');
    const participant=literal(selector.participant);
    // 抽取关系的原文位置，不能拿句中另一个碰巧出现的姓名或房间代替该限制。
    const groupCue=/同事|\b(?:colleagues?|co[- ]?workers?)\b/iu;
    const partyCue=/(?:跟|与|和)(?=[\p{L}\p{N}])|\bwith\s+(?!the (?:most|least|longest|shortest)|a duration)|(?:参会人|参加者)(?:是|有|为)?/giu;
    const fillerBeforeName=/^(?:\s*(?:我的|我们(?:的)?|my\b|our\b|the\b|a\b|an\b))*\s*/iu;
    const partySpans=[...dateSource.matchAll(partyCue)].map(hit=>dateSource.slice(hit.index+hit[0].length).replace(fillerBeforeName,''));
    const namedPartyMatches = partySpans.every(span=>participant && span.startsWith(participant) &&
        (!/^[\p{Script=Latin}\d]/u.test(participant) || !/^[\p{Script=Latin}\d-]/u.test(span.slice(participant.length))));
    if (!namedPartyMatches || groupCue.test(dateSource) && (!participant||!groupCue.test(participant)))
        return hold('你限定了参会人，我还没核实这一项。');
    if (/(?:不含|不包括|排除|除了|除外|不算|只算|不是.{1,22}(?:的会|的日程|的安排))|\b(?:excluding|except|without (?!conflicts?\b)|other than|not (?:with|in|at)|only if)\b/iu.test(dateSource))
        return hold('我还不能可靠地核实这项筛选条件。');
    const naked = dateSource.replace(singleDate,' ').replace(periods,' ').replace(orderWord,' ').replaceAll(orderText,' ');
    // 地点介绍词前后只去掉时间或会议类别，引入地点仍需保留地点字段。
    const room=/会议室|会客室|办公室|办公楼|大厅|大堂|[A-Z]座|\b(?:room|office|lobby|studio|hall|building|campus)\b/iu;
    const englishPlace=/\b(?:in|at|inside)\s+(?!my (?:calendar|schedule)|the calendar|the schedule|duration\b|(?:which|what)\b)(?:the\s+)?([\p{L}\p{N}][^,?？;.]{0,64})/iu.exec(naked);
    const chinesePlace=/(?:地点(?:是|为|在)|位于|在(?!哪[儿里]?|什么时候|日历|我.{0,2}日历|安排里|所有|这[些场]|这段时间))\s*([\p{L}\p{N}][^,，?？;.]{0,64})/u.exec(naked);
    const place=literal(selector.location);
    if ((room.test(dateSource)||englishPlace||chinesePlace)&&!place ||
        place && (englishPlace||chinesePlace) && ![englishPlace?.[1],chinesePlace?.[1]].some(span=>span?.startsWith(place)))
        return hold('我还不能核实你指定的地点。');
    if (selector.category!=='meeting' && /会议|例会|哪场会|\bmeetings?\b/iu.test(dateSource))
        return hold('你是想比较会议，还是所有日程？');
    return {edit:edit&&!probe,probe,query,order:selector.order==='longest'?'max':'min',category:selector.category,period:selector.period,participant,
        location:selector.location,title:selector.titleContains,titleOnly:display?.titleOnly,...(!probe&&change&&{patch:change.patch,adjustment:change.adjustment})};
}

// 用户撤销人员条件并明确点名时保留原日期，要求原范围内的完整名称唯一匹配。
export function replacementDurationRequest(hold: DurationHold | undefined, source: string, input: DurationClock, modelAction?: DurationModel): DurationRequest | undefined {
    if (!hold || hold.choice) return;
    const replacement=replacementInstruction(source);
    if (!replacement) return;
    const stop={held:'请告诉我要改的日程全名和新时间，我先不动原来的安排。',edit:false};
    const age=Date.parse(input.now || '')-Date.parse(hold.now);
    const text=replacement.instruction;
    if (!(age>=0 && age<20*60_000) || !text || noEdit.test(text) || !modify.test(text) || hold.timezone!==(input.timezone||'Asia/Shanghai')) return stop;
    const clock={now:hold.now,timezone:hold.timezone};
    let original=durationRequest(hold.text,clock,
        hold.selector && {type:'calendar_duration_selection',selector:hold.selector});
    // 若前一轮模型的筛选器被拒绝，仅允许严格语法独立核实一段日期和人员条件。
    // 不能沿用对话缓存里的日期，也不能丢弃原来的地点、时段或其他限制。
    if (original && original.held !== undefined && !hold.selector?.location && !hold.selector?.titleContains && !hold.selector?.period && !hold.selector?.throughText)
        original=durationRequest(hold.text,clock);
    if (!original || original.held !== undefined || !original.participant || !original.query || original.title || original.location || original.period || !original.edit ||
        /\b(?:in|at|near|from|inside|outside|on|and|except|excluding|unless|only|if|but|with)\b|地点|位于|除外|只限|其他|之外|在|如果|与|和|跟/iu.test(original.participant)) return stop;
    if (hold.selector?.participant && hold.selector.participant.toLowerCase()!==original.participant.toLowerCase()) return stop;
    const action=updateClause(text,{patch:{startTime:modelAction?.patch?.startTime||modelAction?.selector?.newTime}},input);
    if (!action) return stop;
    const dates=[...action.base.matchAll(singleDate)];
    const query=dates.length===0 ? original.query : dates.length===1 && queryRange(dates[0][0],input);
    const exactTitle=exactReplacementName(action.base.replace(singleDate,'').trim());
    if (!query || !exactTitle) return stop;
    return requireCompatibleEnds({query,edit:true,exactTitle,category:'all',patch:action.patch,adjustment:action.adjustment},source);
}

// 无明示类型时只用标题中可辨认的会议或个人活动，分类不明且有可能影响排名时保留不确定性。
function belongs(event: FeishuCalendarEvent, category: DurationSelector['category']): boolean | undefined {
    if (category === 'all') return true;
    const explicit = copySourceKind(event);
    if (explicit) return explicit === category;
    const kind=durationTitleKind(event.title);
    if (kind) return kind===category;
}

// 参会、地点和主题的未知与不匹配分别处理，名单里有某个人就能证明他受邀。
function filterMatches(event: FeishuCalendarEvent, request: DurationSelection): boolean | undefined {
    const checks=[belongs(event,request.category)];
    const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
    if (request.exactTitle) checks.push(fold(event.title)===fold(request.exactTitle));
    if (request.title) checks.push(fold(event.title).includes(fold(request.title)));
    if (request.location) checks.push(typeof event.location==='string'?fold(event.location)===fold(request.location):undefined);
    const participant = request.participant;
    if (participant) {
        const roster=event.participantFacts || participantFacts(event);
        const group=/^(?:同事(?:们)?|colleagues?|co[- ]?workers?)$/iu.test(participant);
        const names=group ? roster?.relations : roster?.names;
        const match=Array.isArray(names) && names.some(name=>group ? /^(?:同事|colleague|co[- ]?worker)$/iu.test(name) : fold(name)===fold(participant));
        checks.push(match || ((group?roster?.relationsComplete:roster?.complete) === true ? false : undefined));
    }
    return checks.includes(false)?false:checks.includes(undefined)?undefined:true;
}

// 供应商按重叠返回一段日期，比较则按场次开始的本地日期及时段选取。
function inRange(event: FeishuCalendarEvent, request: DurationSelection) {
    const start = event.start.slice(0,10);
    const first = 'date' in request.query ? request.query.date : request.query.range.startDate;
    const last = 'date' in request.query ? request.query.date : request.query.range.endDate;
    if (start < first || start > last) return false;
    if (!request.period) return true;
    if (event.start.length === 10) return false;
    const hour = Number(event.start.slice(11,13));
    if (/上午|早上|morning/u.test(request.period)) return hour < 12;
    if (/下午|afternoon/u.test(request.period)) return hour >= 12 && hour < 18;
    return hour >= 18;
}

// 未核全的列表、重复编号和缺失的时刻不能给写操作提供证明。可能并列的未分类场次同样保留。
export function rankDurations(read: FeishuResult<FeishuCalendarEvent[]> | undefined, request: DurationSelection, timezone: string): RankedResult {
    if (!read?.ok || read.complete !== true || read.partial === true || !Array.isArray(read.data))
        return {held:'我还没读全这段时间的日历，暂时没法比较。'};
    const unknown: number[] = [];
    const ranked: Array<{event: RankedEvent; duration: number}> = [];
    const ids = new Set<string>();
    try {
        for (const raw of read.data) {
            const event = raw && typeof raw.start==='string' ? {...raw,start:localTime(raw.start,timezone),...(raw.end && {end:localTime(raw.end,timezone)})} : raw;
            if (!event?.id || ids.has(event.id) || !event.title || typeof event.start !== 'string') return {held:uncertainty};
            ids.add(event.id);
            const startInstant=instant(raw.start,timezone);
            if (!inRange(event,request)) continue;
            const matches = filterMatches(event,request);
            if (matches === false) continue;
            if (!event.end || !raw.end) return {held:uncertainty};
            const duration = instant(raw.end,timezone) - startInstant;
            if (!(duration > 0)) return {held:uncertainty};
            if (matches) ranked.push({event: {...event, end: event.end},duration});
            else unknown.push(duration);
        }
    } catch { return {held:uncertainty}; }
    if (request.exactTitle && ranked.length!==1) return {held:ranked.length?'有同名日程。你指的是原来几点的那场？':'我没查到这条日程的完整名称，先不改。'};
    const sort = request.order === 'min' ? 1 : -1;
    ranked.sort((a,b) => sort * (a.duration-b.duration) || a.event.start.localeCompare(b.event.start));
    const best = ranked[0]?.duration;
    if (unknown.some(value => best === undefined || sort * (value-best) <= 0)) {
        // 只读时可说明已核实的范围。缺失分类的结果不能作为后续改期的目标。
        if (request.edit===false && !request.probe && !request.patch && request.category==='meeting' &&
            !request.location && !request.participant && !request.title && ranked.length && ranked[1]?.duration!==best) {
            const first=ranked[0].event;
            const label=request.order==='min'?'最短':'最长';
            const finish=first.start.slice(0,10)===first.end.slice(0,10) ? first.end.slice(11) : first.end;
            const clock=request.titleOnly?'':'（'+first.start+'–'+finish+'）';
            return {held:'我能确认的会议里，“'+first.title+'”'+clock+'用时'+label+'。还有日程没标明类型。'};
        }
        return {held:request.participant ? '日历没有提供足够的参会人信息，我还不能确认哪场符合。' : uncertainty};
    }
    return {events:ranked.filter(row=>row.duration===best).map(row=>row.event),duration:best};
}

// 只保存实际展示的候选，使后续“那场”能回到同一项。写入继续由原改期流程重新查证。
export async function prepareDurationSelection(request: DurationRequest, input: CopyClock & { state: ShortTermStateStore; calendar: CalendarAdapter }): Promise<{ok:boolean;reply:string;ids?:string[];choice?:boolean;action?:never} | {action:Extract<CalendarAction,{type:'update_event'}>;candidate:ContextEventCandidate;choice?:never}> {
    if (request.held !== undefined) return {ok:false,reply:request.held};
    let read;
    try { read = await input.calendar.listEvents(request.query); } catch { return {ok:false,reply:'这次没读到日历，暂时没法比较。'}; }
    const ranked = rankDurations(read,request,input.timezone || 'Asia/Shanghai');
    if ('held' in ranked) return {ok:false,reply:ranked.held};
    let {events,duration} = ranked;
    let candidates = events.map((event,index)=>contextCandidate(event,index+1));
    const selection=request.selection;
    if (selection) {
        // 重新比较整批日程，防止确认期间新增、改期或更改分类让原先的并列失效。
        const fields = ['ref','date','startTime','endDate','endTime','title','location'] as const;
        const { candidates: previous, chosen } = selection;
        if (selection.stale || !previous || candidates.length !== previous.length ||
            candidates.some((candidate,i)=>!candidate || fields.some(key=>candidate[key]!==previous[i][key])))
            return {ok:false,reply:'上次的候选已经变化或过期。请重新告诉我要比较的范围。'};
        if (chosen) {
            const index=candidates.findIndex(item=>item?.ref === chosen.ref);
            if (index<0) return {ok:false,reply:'没找到你选的那场，我先不改。'};
            events=[events[index]];
            candidates=[candidates[index]];
        }
    }
    if (!events.length) return {ok:true,reply:request.category==='meeting'?'这段时间没有符合条件的会议。':'这段时间没找到符合条件的安排。',ids:[]};
    if (request.patch && events.length === 1) {
        if (events[0].readonly || events[0].readOnly || events[0].writable===false || events[0].allDay ||
            events[0].recurrence && !events[0].recurrenceId || !candidates[0] || !candidates[0].endTime)
            return {ok:false,reply:'我找到了这场安排，但当前日历不能调整它的时间。'};
        if (request.ends && !request.adjustment) {
            const zone=input.timezone || 'Asia/Shanghai';
            try {
                const target=(request.patch.date || candidates[0].date)+' '+request.patch.startTime;
                const delta=(instant(target,zone)-instant(events[0].start,zone))/60000;
                if (!matchesMovement(request.ends,delta))
                    return {ok:false,reply:'新开始时间和你说的结束时间方向不一致。要保留原时长吗？'};
            } catch { return {ok:false,reply:'我还不能核实这场的起止时间，先不改。'}; }
        }
        return {action:{type:'update_event',target:{kind:'context_event',ref:candidates[0].ref},patch:request.patch,
            ...(request.adjustment && {adjustment:request.adjustment})},candidate:candidates[0]};
    }
    if (request.patch && candidates.length>1 && candidates.length<=8 && candidates.every((item): item is ContextEventCandidate => Boolean(item?.endTime))) {
        const result = recordBusinessResolution({state:input.state,now:input.now,candidates,
            resolution:{kind:'target',candidateRefs:candidates.map(item=>item.ref),reason:'multiple'}});
        return {...result,choice:result.ok};
    }
    const listed = events.slice(0,8);
    if (duration === undefined) return {ok:false,reply:uncertainty};
    const minutes = duration/60000;
    const length = Number.isInteger(minutes) ? minutes+' 分钟' : duration/1000+' 秒';
    const label = request.order==='min'?'最短':'最长';
    const lines = listed.map(event=>{
        const start=event.start,end=event.end;
        const finish=end.length>10 && start.slice(0,10)===end.slice(0,10) ? end.slice(11) : end;
        return '“'+event.title+'” （'+start+'–'+finish+'）';
    });
    const answer = events.length===1 ? lines[0]+'，共 '+length+'。' :
        '有 '+events.length+' 场并列'+label+'，每场 '+length+'。\n'+lines.join('\n')+(listed.length<events.length?'\n还有其他并列场次。':'');
    input.state.update({recent_event_items:listed.map((event,i)=>briefingItemStateFromCalendarEvent(event,i+1))});
    const reply=request.titleOnly && events.length===1 && !request.patch ? events[0].title : answer;
    return {ok:true,reply:reply+(request.probe?'我还没改时间。':'')+(request.patch?'\n你想改哪一场？':''),ids:listed.map(event=>event.id)};
}
