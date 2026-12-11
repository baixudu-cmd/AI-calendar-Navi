// 新建若以清空某时段为前提，只用真实日历回读证明原时段已可用。
import { calendarDayInterval, calendarEventInterval, calendarIntervalsOverlap } from '../calendar/time-interval.js';
import { readCopyDate, type CopyClock } from '../contract/copy-date.js';
import type { CalendarAction } from '../contract/index.js';
import type { CleanupWindow, ShortTermState, ShortTermStateStore } from '../state/index.js';
import type { CalendarAgentRequest } from './types.js';

type ClearanceInput = Pick<CalendarAgentRequest, 'now' | 'timezone' | 'state' | 'calendar' | 'messageId'>;
type RequestedWindow = { text: string; date?: string; start?: number; end?: number };
type LinkedWindow = Partial<CleanupWindow> & { id: string };
type ClearanceResult = { reply: string } | { sourceId: string; window: CleanupWindow };
import { CONVERSATION_LIMITS } from '../state/conversation-records.js';

const clearCalendar=/\b(?:clear|empty)\s+(?:(?:my|the|our)\s+)?(?:calendar|schedule)\b|\b(?:cancel|remove|delete)\s+(?:all|every)\s+(?:(?:my|the|existing)\s+)*(?:appointments?|events?|meetings?)\b|(?:清空.{0,36}|(?:清掉|清除|删掉|取消).{0,30}(?:全部|所有|整个|这段|该段).{0,8})(?:安排|日程|日历|会议)/iu;
const addAfter=/\b(?:(?:and\s+(?:then\s+)?|then\s+|before\s+|so (?:i|we) can\s+)(?:add(?:ing)?|creat(?:e|ing)|book(?:ing)?|schedul(?:e|ing)|put(?:ting)?|stick(?:ing)?|record(?:ing)?)|and\s+(?:then\s+)?(?:put|stick)\b)\b|(?:再|然后|之后)\s*(?:加|新建|新增|记|写|安排|排)/iu;
const dayToken=/\b(?:(?:(?:this|next|last)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow|yesterday|tonight)\b|\b\d{4}-\d{2}-\d{2}\b|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|(?:下下|本|这|下|上)?(?:周|星期|礼拜)[一二三四五六日天]|今天|明天|后天|昨天|今晚/giu;
const casesOfPeriod: Array<[RegExp, number, number]> =[[/\b(?:morning)\b|上午|早上|清晨/iu,0,720],[/\bafternoon\b|下午/iu,720,1080],[/\b(?:evening|night|tonight)\b|晚上|晚间|今晚|傍晚/iu,1080,1440]];
const wholeDay=/\b(?:all day|whole day|entire day)\b|全天|一整天|整天/iu;
const uncertainScope=/\b(?:weekend|week|between days|unless|except|keep)\b|周末|本周|下周(?![一二三四五六日天])|除非|除了|保留|其他日子/iu;
const deniedClear=/(?:\b(?:do not|don['’]t|never|no need to)|(?:不要|不用|别|不必))(?:\s*先)?\s*$/iu;
const directCreate=/^(?:(?:please|also|separately|can you|could you)\s+)*(?:create|schedule|book|add|record)\b|^(?:(?:另外|另一个|顺便|请|帮我|麻烦)\s*)*(?:再加|新建|新增|加|记一下|安排)/iu;
const newTypes=new Set(['create_event','create_events','create_recurring_event','create_and_clarify','create_and_propose_schedule','update_and_create_events','confirm_create','plan_range','confirm_plan','propose_schedule','confirm_schedule','calendar_copy_event']);
const closedTypes=new Set(['dismiss_context']);
const suffixTime=/\b([01]?\d|2[0-4]):([0-5]\d)\s*(?:-|–|—|到|至|\bto\b)\s*([01]?\d|2[0-4]):([0-5]\d)\b/giu;
const genericWord=/^(?:the|a|an|my|new|this|that|call|event|meeting|appointment|schedule|calendar|with)$/iu;

// 引文和识别出的图片内容是资料，清理要求必须来自用户的输入。
function sourceText(text: string): string {
    return text.split('\n\n图片识别内容')[0].normalize('NFKC');
}

// 从清理和新增的先后关系确定原窗口；任何无法核对的范围都留空等用户确认。
function requestedWindow(text: string, clock: CopyClock): RequestedWindow | undefined {
    const raw=sourceText(text), plain=raw.replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』/gu,' ');
    const clear=clearCalendar.exec(plain);
    if (!clear || deniedClear.test(plain.slice(0,clear.index))) return;
    const after=clear.index+clear[0].length;
    const addition=addAfter.exec(plain.slice(after));
    if (!addition) return;
    return readWindow(raw,plain.slice(0,after+addition.index),clock);
}

// 先核对日历日期和窗口边界，再把结果交给编排器。
function readWindow(raw: string, beforeAdd: string, clock: CopyClock): RequestedWindow {
    const dates=[...new Set([...beforeAdd.matchAll(dayToken)].map(([tag])=>
        readCopyDate(/^(?:tonight|今晚)$/iu.test(tag) ? 'today' : tag.toLowerCase(),clock)))];
    const requested={text:raw};
    if (dates.length!==1 || !dates[0] || uncertainScope.test(beforeAdd))
        return requested;
    const date=dates[0];
    const periods=casesOfPeriod.filter(([match])=>match.test(beforeAdd));
    const time=[...beforeAdd.matchAll(suffixTime)];
    if (periods.length>1 || time.length>1 || wholeDay.test(beforeAdd) && (periods.length || time.length))
        return {text:raw,date};
    if (time.length===1) {
        const start=Number(time[0][1])*60+Number(time[0][2]),end=Number(time[0][3])*60+Number(time[0][4]);
        if (end>start && end<=1440 && (!periods.length || start>=periods[0][1] && end<=periods[0][2]))
            return {text:raw,date,start,end};
        return {text:raw,date};
    }
    if (periods.length===1) return {text:raw,date,start:periods[0][1],end:periods[0][2]};
    return wholeDay.test(beforeAdd) ? {text:raw,date,start:0,end:1440} : {text:raw,date};
}

// 只有专门回答清理范围的文字才补前置条件，新增事项的钟点不混进来。
function scopeRefinement(text: string, clock: CopyClock): RequestedWindow | undefined {
    const raw=sourceText(text).trim().replace(/[。.!！]+$/u,'');
    const qualifier=/^(?:(?:请|麻烦)?先清(?:空|掉|理)?|要清理的是|要清的是|(?:for (?:clearing|the cleanup)[,:\s]+)|clear (?:my |the )?(?:calendar|schedule)(?: on| for)?)\s*(.+)$/iu.exec(raw);
    if (!qualifier || /(?:新增|新建|安排一场|\b(?:and|then|before)\s)/iu.test(qualifier[1])) return;
    const result=readWindow(raw,qualifier[1],clock);
    if (result.date && result.start!==undefined) return result;
}

// 沿用会话原话和当时的业务日期，普通日历查询或独立新建不会消除原前置条件。
function pendingWindow(snapshot: ShortTermState, clock: CopyClock): (RequestedWindow & { id: string }) | undefined {
    const closed = new Set<string>();
    let adjustment: RequestedWindow | undefined;
    const turns=snapshot.conversation_context?.turns || [];
    for (const turn of turns.slice().reverse()) {
        const age = Date.parse(clock.now ?? "") - Date.parse(turn.time ?? "");
        if (age<0 || age>=CONVERSATION_LIMITS.confirmationIdleMs || !Number.isFinite(age) || closedTypes.has(turn.actionType)) break;
        if (turn.resolvedCleanupSource) closed.add(turn.resolvedCleanupSource);
        if (closed.has(turn.id) || turn.changes?.some(change=>change.kind==='create')) continue;
        const originalClock={...clock,now:turn.time};
        const window=requestedWindow(turn.text,originalClock);
        if (window)
            return {...(window.start===undefined && adjustment || window),text:window.text,id:turn.id};
        if (!adjustment && turn.actionType==='calendar_clear_required')
            adjustment=scopeRefinement(turn.text,originalClock);
    }
}

// 确认、建议和组合都可能产生新的日历项目或可提交预览。
function creates(action: CalendarAction): boolean {
    if (action.type==='compose_turn') return action.actions.some(creates);
    if (action.type==='clarify') return true;
    return newTypes.has(action.type) && (!("confirmed" in action) || action.confirmed !== false);
}

// 清场只是新建的前提，不能授予删除、移动或含糊确认的权限。
function unprovenMutation(action: CalendarAction, fresh: boolean, pendingDelete: ShortTermState["pending_delete"], raw: string): boolean {
    if (action.type==='compose_turn') return action.actions.some(step=>unprovenMutation(step,fresh,pendingDelete,raw));
    if (action.type==='request_delete_events' || action.type==='update_and_create_events') return true;
    if (action.type==='request_delete_event' || action.type==='update_event') {
        if (fresh || action.target.kind!=='event_query' || !action.target.title) return true;
        const text=sourceText(raw).toLowerCase();
        const title=action.target.title.normalize('NFKC').trim().toLowerCase();
        const pattern=action.type==='update_event'
            ? /^(?:(?:please|can you|could you)\s+)*(?:move|reschedule|shift|postpone|delay|advance|change)\s+|^(?:(?:请|帮我|麻烦)?(?:先)?\s*)(?:把|将|改|挪|推迟|提前)/iu
            : /^(?:(?:please|can you|could you)\s+)*(?:cancel|remove|delete)\s+|^(?:(?:请|帮我|麻烦)?(?:先)?\s*)(?:取消|删除|删掉)\s*/iu;
        const command=pattern.exec(text);
        const at=command ? text.indexOf(title,command[0].length) : -1;
        return title.length<2 || at<0 || /\b(?:if|unless|not|never|maybe|except)\b|如果|除非|不要|先别|不用|除了/iu.test(text) ||
            /[a-z0-9]/iu.test(text[at-1] || '') ||
            /[a-z0-9]/iu.test(text[at+title.length] || '');
    }
    return action.type==='confirm_delete' && action.confirmed &&
        (fresh || !pendingDelete || pendingDelete.source==='date_query' || 'items' in pendingDelete);
}

// 允许独立点名的新安排。标题与原话必须一致，有共同主题时仍沿用原前提。
function independentCreate(action: CalendarAction, text: string, window: Pick<RequestedWindow, "text">): boolean {
    if (!directCreate.test(text) || ['confirm_create','confirm_plan','confirm_schedule'].includes(action.type)) return false;
    const title = 'event' in action ? action.event.title : 'createDraft' in action ? action.createDraft?.title :
        'tasks' in action ? action.tasks?.[0]?.title : undefined;
    const phrase=title?.normalize('NFKC').toLowerCase().trim();
    const current=text.normalize('NFKC').toLowerCase();
    if (!phrase || !current.includes(phrase) || 'events' in action && action.events.length > 1 || 'tasks' in action && (action.tasks?.length ?? 0) > 1) return false;
    const old=window.text.normalize('NFKC').toLowerCase();
    const terms=(phrase.match(/[a-z\d]+|[\p{Script=Han}]{2,}/gu)||[]).filter(word=>!genericWord.test(word));
    const chinese=[...phrase.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map(match=>match[1]);
    return terms.length>0 && !terms.some(term=>old.includes(term)) && !chinese.some(term=>old.includes(term));
}

const previewKeys = ['pending_plan','pending_conflict','pending_schedule'] as const;
type PreviewKey = typeof previewKeys[number];
type Preview = NonNullable<ShortTermState[PreviewKey]>;

// 方案、冲突预览和排程选项各有自己的期限。只给本轮实际生成或修改的预览保留来源。
export function bindClearanceToPreviews(state: ShortTermStateStore, previous: ShortTermState, window: CleanupWindow): void {
    const snapshot=state.snapshot();
    const update: Partial<ShortTermState> = {};
    const bind = <Key extends PreviewKey>(key: Key) => {
        const preview=snapshot[key];
        if (preview && !preview.cleanupWindow && JSON.stringify(previous[key])!==JSON.stringify(preview))
            update[key] = { ...preview, cleanupWindow: window } as ShortTermState[Key];
    };
    previewKeys.forEach(bind);
    if (Object.keys(update).length) state.update(update);
}

// 把原事项重新说一遍不会清掉它的前提，另一个有明确名称的新事项沿用旧流程。
function samePreviewTitle(preview: Preview, action: CalendarAction, raw: string): boolean {
    const normalize = (value: string | undefined) => value?.normalize('NFKC').trim().toLowerCase() ?? '';
    const current = [
        'event' in action ? action.event.title : undefined,
        'createDraft' in action ? action.createDraft?.title : undefined,
        ...('tasks' in action ? (action.tasks ?? []).map(task => task.title) : []),
        ...('events' in action ? action.events.map(event => event.title) : []),
    ].map(normalize).filter(Boolean);
    const known = 'action' in preview
        ? ('events' in preview.action ? preview.action.events.map(event => event.title) : [preview.action.event.title])
        : 'tasks' in preview ? preview.tasks.map(task => task.title) : preview.options.flatMap(option => option.items.map(item => item.title));
    const text = normalize(sourceText(raw));
    return known.map(normalize).some(title=>title && (text.includes(title) ||
        current.some(name=>name.includes(title) || title.includes(name))));
}

// 用户确认或续改这份预览时，使用预览自己的清理条件，短信式转述也不能绕开它。
function linkedWindow(snapshot: ShortTermState, action: CalendarAction, raw: string): LinkedWindow | undefined {
    if (action.type==='confirm_plan')
        return snapshot.pending_plan?.id===action.planId ? snapshot.pending_plan.cleanupWindow : undefined;
    if (action.type==='confirm_create') return snapshot.pending_conflict?.cleanupWindow;
    if (action.type==='confirm_schedule' || action.type==='propose_schedule' && action.contextRef==='pending_schedule')
        return snapshot.pending_schedule?.cleanupWindow;
    if (action.type==='plan_range' && action.contextRef) return snapshot.pending_plan?.cleanupWindow;
    if (!(creates(action) || unprovenMutation(action,false,snapshot.pending_delete,raw))) return;
    const available=previewKeys.map(key=>snapshot[key]).filter((preview): preview is Preview & { cleanupWindow: CleanupWindow } => !!preview?.cleanupWindow);
    const choicesForSource=directCreate.test(sourceText(raw)) ? available.filter(preview=>samePreviewTitle(preview,action,raw)) : available;
    const choices=[...new Map(choicesForSource.map(preview=>[JSON.stringify(preview.cleanupWindow),preview.cleanupWindow])).values()];
    return choices.length===1 ? choices[0] : choices.length ? {id:''} : undefined;
}

// 用正向、完整的日历结果证明原窗口空着；绝不执行删除。
export async function checkClearBeforeCreate(input: ClearanceInput, action: CalendarAction, raw: string, requestId: string): Promise<ClearanceResult | undefined> {
    const clock={now:input.now,timezone:input.timezone};
    const snapshot=input.state.snapshot();
    const fresh=requestedWindow(raw,clock);
    const linked=linkedWindow(snapshot,action,raw);
    const retained: (LinkedWindow & { text?: string }) | undefined = fresh ? {...fresh,id:input.messageId || requestId} : linked || pendingWindow(snapshot,clock);
    if (!retained || !fresh && !linked && retained.text !== undefined && independentCreate(action,sourceText(raw),{text:retained.text})) return;
    if (linked && !linked.id) return {reply:'你想继续哪份待确认的安排？请先告诉我名称。'};
    const refinement=!fresh && retained.start===undefined && scopeRefinement(raw,clock);
    const pending=refinement ? {...retained,...refinement} : retained;
    const mutation=unprovenMutation(action,Boolean(fresh || refinement),snapshot.pending_delete,raw);
    if (!creates(action) && !mutation && !fresh && !refinement) return;
    if (!pending.date) return {reply:'你想先清哪天、哪段时间的安排？新安排先留着。'};
    if (pending.start===undefined || pending.end===undefined) return {reply:'你想先清这天的全天，还是其中哪段时间？新安排先留着。'};
    let listed;
    try {
        listed=await input.calendar.listEvents({date:pending.date});
    } catch {
        return {reply:'我暂时没能完整核对这段时间，新安排先留着。'};
    }
    if (!listed?.ok || listed.complete!==true || !Array.isArray(listed.data))
        return {reply:'我暂时没能完整核对这段时间，新安排先留着。'};
    const day=calendarDayInterval(pending.date);
    const events=listed.data.map(event=>({event,interval:event && calendarEventInterval(event,pending.date)}));
    if (!day || events.some(({event,interval})=>!interval || typeof event.end!=='string' ||
        typeof event.id!=='string' || !event.id || typeof event.title!=='string' || !event.title.trim()))
        return {reply:'有日程的时间还没核对清楚，新安排先留着。'};
    const window={startMinute:day.startMinute+pending.start,endMinute:day.startMinute+pending.end};
    const occupied=[...new Set(events.filter(item=>item.interval && calendarIntervalsOverlap(item.interval,window)).map(item=>item.event.title))];
    if (occupied.length)
        return {reply:'这段还有'+occupied.slice(0,3).map(title=>'“'+title+'”').join('、')+'。你想先取消哪几场？新安排还没加。'};
    if (mutation || refinement) return {reply:'我查过了，这段时间已经空着。你想把新安排定在几点？'};
    return {sourceId:pending.id,window:{id:pending.id,date:pending.date,start:pending.start,end:pending.end}};
}
