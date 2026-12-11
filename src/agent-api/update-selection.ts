// 按序号改期先展示实际候选，只有用户选定已展示的场次后才沿用查实的平移幅度。
import { calendarDayInterval } from '../calendar/time-interval.js';
import type { CalendarAdapter } from '../calendar/action-executor.js';
import type { CalendarAction, EventQueryReference } from '../contract/index.js';
import type { ContextEventCandidate, PendingResolution } from '../state/business-resolution.js';
import { createShortTermStateStore, type ShortTermState } from '../state/index.js';
import type { CalendarAgentRequest } from './types.js';

type OrdinalInput = Pick<CalendarAgentRequest, 'state' | 'calendar' | 'now' | 'timezone'>;
type OrdinalRequest = { supported: true; date?: string; minutes: number; number: number; tokens: string[]; label?: string };
type PendingOrdinal = PendingResolution & { shiftMinutes: number };
type OrdinalResult =
    | { action: Extract<CalendarAction, { type: 'update_event' }>; selection: ContextEventCandidate; ok?: never; reply?: never }
    | { action?: never; selection?: never; ok: boolean; reply: string };
import { localToday } from '../reply/event-format.js';
import { businessResolutionQuestion, contextCandidate, normalizeTimeAdjustment, recordBusinessResolution } from '../state/business-resolution.js';
import { shiftFromSource } from './update-shift-source.js';
import { hasStartTimeEvidence } from '../tool-contract/time-evidence.js';
import { findEventsByStructuredQuery } from './event-query.js';
import { canAcceptScheduleChoice } from './schedule-choice.js';

const ordinals: Partial<Record<string, number>> ={first:1,second:2,third:3,fourth:4,fifth:5,sixth:6,seventh:7,eighth:8};
const ordinal=String.raw`(?:first|second|third|fourth|fifth|sixth|seventh|eighth|[1-8](?:st|nd|rd|th))`;
const enOpen=new RegExp(String.raw`^(?:(?:please|(?:could|would|can) you) )*(move|shift|push|reschedule|postpone|delay|advance) (?:the|my|our) (${ordinal}) (.+)`,'u');
const enAmount=/^(.*?)\s+((?:(?:back|later|earlier)(?:\s+by)?|by)\s+[^;!?，。]+)$/u;
const zhOpen=/^(?:(?:请|麻烦|帮我)\s*)*(?:把|将)\s*((?:今天|明天|后天|\d{4}-\d{2}-\d{2})?)\s*第([1-8一二三四五六七八])(?:场|次|个)\s*(.+)$/u;
const zhAmount=/^(.*?)\s*((?:推迟|延后|提前|往后[挪移推放调]?|往前[挪移提放调]?)\s*[^,，。；;]+)$/u;
const enConfirm=new RegExp(String.raw`^(?:yes[,\s]+)?(?:(?:option|number)\s+([1-8])|(?:the\s+)?(${ordinal})(?:\s+one)?)$`,'u');
const enNamed=new RegExp(String.raw`^(?:(?:please )?(?:(?:use (?:your|the) tools? to )?(?:check|identify|find|figure out|look up) (?:which (?:one|meeting|event) is )?)|i mean )?the (${ordinal}) (.+?) and (?:move|shift|push|reschedule) (?:it|that (?:one|meeting|event)) (back|later|earlier)$`,'u');
const noOverlap=/\s+(?:without (?:any )?(?:overlaps?|conflicts?)|so (?:that )?(?:there(?:'s| is) no (?:overlap|conflict)|it (?:doesn't|does not|won't) (?:overlap|conflict)))$/u;
const noNewDetails=/^i (?:don't|do not) have (?:any )?(?:more|other|further) (?:details|information)(?: to (?:identify|find|locate) (?:it|the (?:(?:right|correct) )?(?:meeting|event|appointment)))?\.\s+/u;
const repeat=/^(?:(?:please )?(?:show|list|repeat) (?:those |the )?(?:options|choices|candidates) again|请?\s*再(?:列|发|说)(?:一遍|一下|一次)?(?:刚才的)?(?:候选(?:项|场次)?|选项|那几场))$/u;
// 用户直接说选哪一场时，承认常见的指代、选择和改期语序，仍由后缀和已展示日程核对。
const zhAck=String.raw`(?:(?:对|是的|没错|好的?|嗯)[,\s]*)?`;
const zhSelfChoice=String.raw`我(?:们)?\s*(?:的意思\s*是|(?:(?:刚才|前面|先前)\s*)?(?:是\s*)?(?:(?:想要|想|要|打算|希望)\s*)?(?:指|说|选|改|挪|调整)\s*(?:的\s*)?(?:就是|是)?)`;
const zhChoice=String.raw`(?:就是|就\s*选|就|是|选|确认|${zhSelfChoice})`;
const zhOrdinal=new RegExp(String.raw`^${zhAck}(?:${zhChoice}\s*)?第\s*([1-8一二三四五六七八])\s*(?:场|次|个|项|条)(.*)$`,'u');
const exactChoice=new RegExp(String.raw`^(?:i (?:mean|choose) |yes,\s*|${zhAck}${zhChoice})\s*(.+)$`,'u');
const sourceClock=/^(原来|原定)?\s*((?:凌晨|清晨|早上|上午|中午|下午|晚上)?\s*(?:\d{1,2}:[0-5]\d|(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})点(?:半|一刻|三刻|(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})分?)?))(?=$|[\s的那这,、])/u;
const changesChoice=/\b(?:instead|different time|cancel)\b|[改挪移换](?:到|成|为)|(?:推迟|提前|往[后前])(?:\d|[一二两三四五六七八九十半])|取消|别改|不要改/u;
const vagueChoice=/^(?:就(?:那|这)(?:个|场)(?:吧|就好)?|(?:请|麻烦你?)?\s*再(?:查|核对)(?:一下|一遍)?|我还是不确定是哪(?:个|场))$/u;
const bareAcknowledgement=/^(?:yes|ok|okay|that one|是|对|可以|好|好的|确认|就那(?:个|场)|就这(?:个|场))(?:吧|了)?$/u;
const kindWords=/^(?:meeting|session|appointment|event|review|call|workshop|calendar|a|an|the)$/u;
const badScope=/\b(?:today|tomorrow|yesterday|last|next|previous|tonight|week|weekend|month|year|morning|afternoon|evening|with|without|unless|not|except)\b|(?:今天|明天|后天|昨天|前天|周末|点钟|今晚|上午|下午|晚上|凌晨|下[周月]|这[周月]|上[周月]|如果|除非|不要|先别|不改|除了)|\d{1,2}:\d{2}/u;

// 统一大小写和全角字，用原话中的姓名或标题查询日历。
function fold(text: string | undefined): string { return (text || '').normalize('NFKC').trim().toLowerCase().replace(/[’＇]/gu,"'").replace(/\s+/gu,' '); }
// 只认限定数量的序号，避免把其他数字误作为列表编号。
function position(value: string): number { return ordinals[value] || parseInt(value,10) || '一二三四五六七八'.indexOf(value)+1; }
// 识别按名称加序号的整场平移，并分开源日程日期和移动分钟数。
function initialRequest(text: string, { now, timezone }: Pick<OrdinalInput, "now" | "timezone">): OrdinalRequest | { supported: false } | undefined {
    const en=enOpen.exec(text), zh=en ? undefined : zhOpen.exec(text);
    const occurrence = en ?? zh;
    if (!occurrence) return;
    const fields = (en ? enAmount : zhAmount).exec(occurrence[3]);
    if (!fields) return {supported:false};
    let name=fields[1].trim();
    const spoken=fields[2].trim().replace(/^往后推/u,'推迟').replace(/^往前提/u,'提前');
    const minutes=shiftFromSource(spoken,en?.[1]);
    let rawDay=zh?.[1];
    if (en) {
        const atEnd=/\s+(?:on )?(today|tomorrow|\d{4}-\d{2}-\d{2})$/u.exec(name);
        if (atEnd) {
            rawDay=atEnd[1];
            name=name.slice(0,atEnd.index).trim();
        }
    }
    if (!rawDay && zh) {
        const atEnd=/(今天|明天|后天|\d{4}-\d{2}-\d{2})$/u.exec(name);
        if (atEnd) {
            rawDay=atEnd[1];
            name=name.slice(0,atEnd.index).trim();
        }
    }
    const offsets: Partial<Record<string, number>> = { today: 0, tomorrow: 1, 今天: 0, 明天: 1, 后天: 2 };
    const offset = rawDay ? offsets[rawDay] : undefined;
    const today=offset === undefined ? undefined : localToday(now,timezone);
    const date=offset === undefined ? rawDay || undefined : today &&
        new Date(Date.parse(today+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
    const tokens=en ? (name.match(/[\p{L}\p{N}'-]+/gu)||[]).filter(word=>!kindWords.test(word)) : [];
    const label=zh ? name.replace(/(?:会议|日程|活动|安排|约会|会)$/u,'') : undefined;
    if (minutes === undefined || !normalizeTimeAdjustment({kind:'shift',minutes}) || badScope.test(name) || /[,“”「」";；。.!?？]/u.test(name) ||
        rawDay && !calendarDayInterval(date || '') || (en ? !tokens.length : !label || label.length < 2)) return {supported:false};
    return {supported:true,date,minutes,number:position(occurrence[2]),tokens,label};
}

// 用既有查询器检查完整性；醒目候选只按原话特征及实际开始时间整理。
async function ordinalCandidates(request: OrdinalRequest, input: OrdinalInput): Promise<{ ok: true; candidates: ContextEventCandidate[] } | { ok: false; message: string }> {
    const calendar: CalendarAdapter = { ...input.calendar, async listEvents(query) {
        const read = await input.calendar.listEvents(query);
        return read.ok && read.complete === true ? read : { ok: false, code: 'api_error', message: '这次没读全日历，请稍后再试。' };
    } };
    const target: EventQueryReference = { kind: 'event_query', ...(request.date ? { date: request.date } : {}) };
    const found = await findEventsByStructuredQuery(target, createShortTermStateStore(), calendar, input);
    if (!found.ok) return found;
    const candidates=found.events.filter(event=>{
        const name = fold(event.title);
        const words: string[] = name.match(/[\p{L}\p{N}'-]+/gu)||[];
        return !event.readonly && event.end && (request.label ? name.includes(request.label) : request.tokens.every(word=>words.includes(word)));
    }).sort((left,right)=>left.start.localeCompare(right.start) || left.title.localeCompare(right.title))
        .map((event,index)=>contextCandidate(event,index+1)).filter((candidate): candidate is ContextEventCandidate => !!candidate?.endTime);
    if (candidates.length < request.number || candidates.length > 8)
        return {ok:false,message:'我还没法核实第几场。可以发我原来的日期或完整名称。'};
    return {ok:true,candidates};
}

// 标题可以带成对引号，原来展示的标题本身不参与松散匹配。
function exactTitle(text: string, title: string): boolean {
    const quoted=/^(?:"([^"]+)"|“([^”]+)”|「([^」]+)」|『([^』]+)』)$/u.exec(text);
    return fold(title)===(quoted ? quoted.slice(1).find(Boolean) : text);
}

// 加写的标题和钟点只能印证序号，任何一个与原场次矛盾都不能提交。
function matchesOrdinalDetail(text: string, candidate?: ContextEventCandidate): boolean {
    if (!candidate || /[?？]/u.test(text) || changesChoice.test(text)) return false;
    const literal=text.replace(/^[\s,、:]+/u,'').trim();
    if (exactTitle(literal,candidate.title)) return true;
    const detail=literal.replace(/(?:吧|就好)$/u,'').trim();
    if (!detail || exactTitle(detail,candidate.title)) return true;
    const clock=sourceClock.exec(detail);
    if (!clock || !hasStartTimeEvidence({startTime:candidate.startTime.slice(0,5),startTimeEvidence:clock[2]},clock[2]))
        return false;
    const remainder=detail.slice(clock[0].length).trim();
    const reference=/^(?:的|那一?场|这一?场)[,\s]*/u.exec(remainder);
    const name=reference ? remainder.slice(reference[0].length) : remainder;
    return name ? exactTitle(name,candidate.title) : Boolean(clock[1] || reference);
}

// 只按本轮确实选中的展示编号和标题执行；同名排序还须同日且没有并列。
function selectedCandidate(text: string, pending: PendingOrdinal): ContextEventCandidate | undefined {
    const en=enConfirm.exec(text);
    if (en) return pending.candidates[position(en[1] || en[2])-1];
    const zh=zhOrdinal.exec(text);
    if (zh) {
        const candidate=pending.candidates[position(zh[1])-1];
        return matchesOrdinalDetail(zh[2],candidate) ? candidate : undefined;
    }
    const exact=exactChoice.exec(text);
    if (exact && !/[?？]/u.test(text) && !changesChoice.test(text)) {
        const matches=pending.candidates.filter(candidate=>exactTitle(exact[1],candidate.title));
        if (matches.length===1) return matches[0];
    }
    const named=enNamed.exec(text.replace(noNewDetails,'').replace(noOverlap,''));
    if (!named || (named[3] === 'earlier' ? -1 : 1) !== Math.sign(pending.shiftMinutes)) return;
    const same=pending.candidates.filter(candidate=>fold(candidate.title)===named[2]);
    if (same.some((item,index)=>index && (item.date!==same[0].date || item.startTime<=same[index-1].startTime))) return;
    return same[position(named[1])-1];
}

// 模型选中的引用必须在刚展示的列表里，且原话的序号、名称、地点或钟点能唯一核对。
function modelSelectedCandidate(action: CalendarAction, text: string, pending: PendingOrdinal): ContextEventCandidate | undefined {
    if (action.type !== 'update_event' || action.target.kind !== 'context_event' ||
        action.adjustment?.kind !== 'shift' || action.adjustment.minutes !== pending.shiftMinutes ||
        Object.keys(action.patch).length || !canAcceptScheduleChoice(text) || changesChoice.test(text)) return;
    const ref = action.target.ref;
    const candidate = pending.candidates.find(item => item.ref === ref);
    if (!candidate) return;
    const ordinals = [...text.matchAll(/第\s*([1-8一二三四五六七八])\s*(?:场|次|个|项|条)/gu)]
        .map(match => position(match[1]));
    if (ordinals.some(number => number !== candidate.displayOrder)) return;
    const matchedFields = pending.candidates.filter(item =>
        [item.title, item.location].some(value => value && fold(value).length > 1 && text.includes(fold(value))));
    if (matchedFields.length && !matchedFields.some(item => item.ref === ref)) return;
    const times = [...text.matchAll(/(?:凌晨|清晨|早上|上午|中午|下午|晚上)?\s*(?:\d{1,2}:[0-5]\d|(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})点(?:半|一刻|三刻|(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})分?)?)/gu)];
    const matchesTime = (item: ContextEventCandidate) => times.some(match =>
        hasStartTimeEvidence({startTime:item.startTime.slice(0, 5),startTimeEvidence:match[0].trim()},text));
    if (times.length && !matchesTime(candidate)) return;
    if (ordinals.length || matchedFields.length === 1 || (times.length && pending.candidates.filter(matchesTime).length === 1))
        return candidate;
}

// 同一话题继续展示已有候选。更新本轮展示时间，保留最初期限和已核实的改动幅度。
function redisplayOrdinal(input: OrdinalInput, pending: PendingOrdinal): OrdinalResult {
    input.state.update({pending_resolution:{...pending,createdAt:input.now ?? pending.createdAt}});
    return {ok:true,reply:businessResolutionQuestion(pending,pending.candidates,true)};
}

// 上一条回执须确实展示了这组候选；同一时间戳的其他追问也不能冒用它们。
function lastDisplayedOrdinal(snapshot: ShortTermState, now?: string): PendingOrdinal | undefined {
    const pending=snapshot.pending_resolution,last=snapshot.conversation_context?.turns.at(-1);
    if (!pending?.shiftMinutes || pending.status || last?.status!=='complete' || last.actionType!=='clarify' ||
        pending.createdAt!==last.time || !(pending.expiresAt>Date.parse(now ?? ""))) return;
    const display=businessResolutionQuestion(pending,pending.candidates).split('\n').slice(1);
    const lines=last.assistantText?.split('\n') || [];
    if (display.length && display.every(line => lines.includes(line))) return { ...pending, shiftMinutes: pending.shiftMinutes };
}

// 沿用服务端核实的原始幅度，模型输出的编号和时间不会覆盖用户原话。
function selectedShift(choice: ContextEventCandidate, pending: PendingOrdinal): OrdinalResult {
    return {selection:choice,action:{type:'update_event',target:{kind:'context_event',ref:choice.ref},
        patch:{},adjustment:{kind:'shift',minutes:pending.shiftMinutes}}};
}

// 只让当前列表的追问顺延候选，新的要求要重新辨别。
function reasksDisplayedOrdinal(text: string, pending: PendingOrdinal): boolean {
    if (repeat.test(text)) return true;
    if (changesChoice.test(text)) return false;
    if (vagueChoice.test(text) || bareAcknowledgement.test(text) || enConfirm.test(text) ||
        enNamed.test(text.replace(noNewDetails,'').replace(noOverlap,''))) return true;
    const affirmative=exactChoice.exec(text);
    if (affirmative && pending.candidates.some(candidate=>exactTitle(affirmative[1],candidate.title))) return true;
    const zh=zhOrdinal.exec(text);
    if (!zh) return false;
    const detail=zh[2].replace(/^[\s,、:]+|(?:吗|么)?[?？]$|(?:吧|就好)$/gu,'').trim();
    return !detail || sourceClock.test(detail) || pending.candidates.some(candidate=>exactTitle(detail,candidate.title));
}

// 只在模型把已有选择误判为对话时恢复明示的列表序号，其他答复仍按原语义处理。
export function resolveOrdinalReply(action: CalendarAction, input: OrdinalInput, text: string): OrdinalResult | undefined {
    const pending=lastDisplayedOrdinal(input.state.snapshot(),input.now);
    if (!pending) return;
    const normalized=fold(text).replace(/[。.!！]+$/u,'');
    const index=zhOrdinal.test(normalized) || enConfirm.test(normalized) ||
        enNamed.test(normalized.replace(noNewDetails,'').replace(noOverlap,''));
    const choice=index && selectedCandidate(normalized,pending);
    if (choice) return selectedShift(choice,pending);
    if (reasksDisplayedOrdinal(normalized,pending)) return redisplayOrdinal(input,pending);
    if (action.type==='scope_decline')
        input.state.update({pending_resolution:{...pending,expiresAt:Date.parse(input.now ?? "")}});
}

// 组合和图片入口未登记新的候选时不允许把原话中的序号变成可执行目标。
export function requiresOrdinalSource(text: string): boolean { const source=fold(text); return enOpen.test(source) || zhOpen.test(source); }

// 另一件明确点名的改期可以走原流程，含糊确认始终留在原候选范围内。
function namesIndependentUpdate(action: Extract<CalendarAction, { type: "update_event" }>, text: string, pending: PendingOrdinal): boolean {
    if (action.target?.kind!=='event_query' || !/^(?:please |帮我|麻烦)?(?:move |shift |push |reschedule |change |把|将)/u.test(text)) return false;
    const name=fold(action.target.title);
    const at=text.indexOf(name);
    return name.length>=2 && !kindWords.test(name) && at>=0 &&
        !/[a-z0-9]/u.test(text[at-1] || '') && !/[a-z0-9]/u.test(text[at+name.length] || '') &&
        pending.candidates.every(item=>!fold(item.title).includes(name));
}

// 唯有正常日历入口能登记按序号的改期或使用用户的后续确认。
export async function resolveOrdinalUpdate(action: CalendarAction, input: OrdinalInput, text: string): Promise<OrdinalResult | undefined> {
    if (action.type !== 'update_event' && (action.type !== 'clarify' || action.createDraft ||
        !action.missing.length || action.missing.some(field=>!['target','itemNumber'].includes(field)))) return;
    const normalized=fold(text).replace(/[。.!！]+$/u,'');
    const snapshot=input.state.snapshot(), pending=snapshot.pending_resolution;
    const usable=lastDisplayedOrdinal(snapshot,input.now);
    const choice = usable && (modelSelectedCandidate(action, normalized, usable) || selectedCandidate(normalized, usable));
    if (usable && choice) {
        const resolution = action.type === 'clarify' ? action.resolution : undefined;
        const sameOrder = action.type === 'clarify' && (!resolution || resolution.kind === 'target' &&
            resolution.candidateRefs.length === usable.candidateRefs.length &&
            usable.candidateRefs.every((ref, index) => ref === resolution.candidateRefs[index]));
        const sameShift=action.type==='update_event' && action.adjustment?.kind==='shift' &&
            action.adjustment.minutes===usable.shiftMinutes && !Object.keys(action.patch).length &&
            (action.target.kind !== 'context_event' || action.target.ref === choice.ref);
        if (sameOrder || sameShift) return selectedShift(choice,usable);
        return redisplayOrdinal(input,usable);
    }
    const request=initialRequest(normalized.replace(/[?？]+$/u,''),input);
    if (request) {
        if (!request.supported || action.type==='update_event' && (action.adjustment?.kind!=='shift' ||
            action.adjustment.minutes!==request.minutes || Object.keys(action.patch).length))
            return {ok:false,reply:'请告诉我原来是哪场，以及要把整场往前还是往后挪多久。'};
        const found=await ordinalCandidates(request,input);
        if (!found.ok) return {ok:false,reply:found.message};
        const candidateRefs=found.candidates.map(({ref})=>ref);
        return recordBusinessResolution({state:input.state,now:input.now,candidates:found.candidates,shiftMinutes:request.minutes,
            resolution:{kind:'target',candidateRefs,reason:'multiple'}});
    }
    if (usable && action.type==='update_event' && namesIndependentUpdate(action,normalized,usable)) return;
    if (usable && (action.type==='update_event' || action.resolution || repeat.test(normalized))) {
        if (reasksDisplayedOrdinal(normalized,usable)) return redisplayOrdinal(input,usable);
        return {ok:false,reply:businessResolutionQuestion(usable,usable.candidates)};
    }
    if (pending?.shiftMinutes && action.type==='update_event' &&
        (enConfirm.test(normalized) || zhOrdinal.test(normalized) ||
            bareAcknowledgement.test(normalized) ||
            action.target.kind==='context_event' && pending.candidateRefs.includes(action.target.ref)))
        return {ok:false,reply:'刚才那组候选已经失效，请重新说明要改哪一场。'};
}
