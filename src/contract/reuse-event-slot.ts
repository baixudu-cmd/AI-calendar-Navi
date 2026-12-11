// 把新日程的授权与借用的旧时段分别绑定到用户原话。
import { readCopyDate, type CopyClock } from './copy-date.js';
import type { ShortTermState } from '../state/index.js';
import type { CalendarAction, EventDraft } from './index.js';

type ReuseSlotSource =
    | { kind: 'ended'; category?: 'meeting' | 'appointment' }
    | { kind: 'previous'; category?: never }
    | { kind: 'last_week'; title: string; category?: never }
    | { kind: 'named'; title: string; date: string; category?: never };

export type ReuseSlotIntent = {
    blocked?: boolean;
    event?: Pick<EventDraft, 'title' | 'date'>;
    source?: ReuseSlotSource;
    startOnly?: boolean;
    continuation?: boolean;
};
import { independentActions, unprovenCalendarMutation } from './calendar-copy.js';

const quotes=/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu;
const enCreate=/^(?:(?:please|(?:can|could|would) you)\s+|(?:i (?:want|need|would like)|i['’]d like) to\s+)*(?:create|schedule|add|book|record|put)\s+/iu;
const zhCreate=/^(?:(?:请|帮我|麻烦|另外)\s*)*(?:新建|新增|另建|安排|加上|记下)\s*|^(?:(?:请|帮我|麻烦)\s*)*(?:把|将)\s*/u;
const originalClock=/\b(?:the )?(?:same|usual|original) (?:start )?(?:time|slot)\b|沿用|同一(?:个)?(?:时间|时段|钟点)|(?:按|用|照着)(?:原来|上次|上一场).{0,10}(?:时间|时段|钟点)/iu;
const newCalendar=/\b(?:add|create|schedule|book|record|put|pop|stick)\b|新建|新增|另建|安排|加进|放进|记入/iu;
const linkedEffects=/\b(?:if|unless|after|before|only when|first|clear|cancel|delete|send|e-?mail|text|notify|invite|remind|attendees?|participants?)\b|如果|要是|除非|等到|之后才|清空|清掉|先取消|发(?:消息|邮件|短信)|通知|邀请|提醒|参会人|多人/iu;
const readRequest=/^(?:(?:please |can you )?(?:show|list|where|when|what|who|how many)\b|(?:请问|查询|看一下|我想看|有没有)|.{1,50}(?:几点|哪天|在哪|有几个)[?？]?$)/iu;
const explicitCopy=/^(?:(?:please|also|just|can you|could you)\s+)*(?:copy|clone|duplicate)\b|^(?:请|帮我|麻烦)?\s*(?:复制|拷贝|(?:把|将).{1,100}(?:复制|拷贝))/iu;
const enRelation=/\b(?:(start(?:ing)?)\s+)?(?:at|for)\s+(?:the\s+)?same\s+(?:(start)\s+)?time\s+as(?=\s)/iu;
const zhRelation=/[，,;；\s]+(?:(开始|起始)(?:时间|钟点)\s*)?(?:沿用|用|按|照着|跟|和)/u;
const pendingTypes=new Set(['reuse_slot_needs_source','reuse_slot_needs_details','reuse_slot_held','reuse_slot_conflict']);
const pendingAge=15*60_000;
const ZH_CATEGORY: Partial<Record<string, 'meeting' | 'appointment'>> = { 会: 'meeting', 会议: 'meeting', 预约: 'appointment' };

function normalized(value: unknown): string { return String(value || '').normalize('NFKC').trim(); }
function mask(text: string): string { return text.replace(quotes, value=>' '.repeat(value.length)); }
function fold(text: string): string { return text.trim().toLowerCase().replace(/\s+/gu,' '); }

// 日期和标题要分别占据完整字段。只允许去掉明示的新建用语。
function targetDetails(text: string, clock: CopyClock): ReuseSlotIntent["event"] {
    let body=text.trim().replace(/[，,;；]+$/u,'');
    const lead=enCreate.exec(body) || zhCreate.exec(body);
    if (!lead) return undefined;
    body=body.slice(lead[0].length).replace(/^(?:(?:the|a|an|my)\s+)?(?:new\s+)?(?:event|meeting|appointment)\s+(?:(?:called|named|titled)\s+)?|^(?:一个|一场)?(?:新)?(?:日程|会议)(?:叫|标题是|名为)\s*/iu,'');
    const plain=mask(body);
    const split=[...plain.matchAll(/(?<=\s)(?:on|for)(?=\s)|(?:安排|定|放)(?:在|到)|(?=(?:今天|明天|后天|下周[一二三四五六日天]|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d{4}-\d{2}-\d{2})$)/giu)]
        .find(part=>readCopyDate(fold(body.slice(part.index+part[0].length)),clock));
    if (!split) return undefined;
    const date=readCopyDate(fold(body.slice(split.index+split[0].length)),clock);
    const subject=body.slice(0,split.index).trim().replace(/\s+to\s+(?:(?:my|the)\s+)?calendar$|(?:加进|记入)(?:我的)?日历$/iu,'').trim();
    const quoted=[...subject.matchAll(quotes)];
    const title=quoted.length===1 && quoted[0][0]===subject ? subject.slice(1,-1).trim() : subject;
    if (!title || title.length>160 || quoted.length && quoted[0][0]!==subject || /^(?:it|that|this|a new one|event|meeting|appointment|这场|那场|日程|会议)$/iu.test(title) ||
        /\b(?:and|or|then)\b|另外|并且|然后|[.!,，。；;?？]/iu.test(mask(subject))) return undefined;
    return date ? {title,date} : undefined;
}

// 只承接能独立证明的原场次。近期结束、上一轮已确认和明确名称日期共享回读。
function sourceDetails(text: string, clock: CopyClock): ReuseSlotSource | undefined {
    const raw=text.trim().replace(/^(?:的)?\s*|(?:的)?(?:开始|起始|起止)?(?:时间|钟点|时段)(?:一样|不变)?$/gu,'').trim();
    const plain=fold(mask(raw));
    const latest=/^(?:the )?(?:(?:calendar )?(event|meeting|appointment|session|one) (?:that )?(?:just (?:ended|finished)|(?:we|i) just (?:had|finished|ended))|(?:last|most recent) (?:finished|completed|ended) (event|meeting|appointment|session))$/iu.exec(plain);
    const latestZh=/^(?:刚(?:刚)?结束的|刚(?:才|刚)开完的|最近结束的)(?:那(?:一)?场|上一场)?(日程|会|会议|活动|预约)?$/u.exec(plain);
    if (latest || latestZh) {
        const category=latest?.[1] || latest?.[2] || ZH_CATEGORY[latestZh?.[1] ?? ''];
        return {kind:'ended',...(category === 'meeting' || category === 'appointment' ? {category} : {})};
    }
    if (/^(?:the )?(?:event|one|meeting|appointment|session) (?:i|we) just (?:checked|confirmed|discussed)$|^(?:刚才|刚刚)(?:看过|查看|确认|核对|提到)的(?:那(?:一)?场|那个)(?:会议|日程|活动|预约)?$/iu.test(plain)) return {kind:'previous'};
    const lookback=/^(?:last week['’]s|上周的?)\s*/iu.exec(raw);
    const boundary=/(?<=\s)(?:from|on)(?=\s)|(?:在|从)(?=\s*(?:\d|上周|昨天|今天|明天))/iu.exec(mask(raw));
    const lead=/^(?:the )?(?:event|meeting|appointment|session)\s+(?=[“"「『'])/iu;
    const operand=(lookback ? raw.slice(lookback[0].length) : boundary ? raw.slice(0,boundary.index) : '').replace(lead,'').trim();
    const quoted=[...operand.matchAll(quotes)];
    const title=quoted.length===1 && quoted[0][0]===operand ? operand.slice(1,-1).trim() : operand;
    if (!title || title.length>160 || quoted.length && quoted[0][0]!==operand || /\b(?:or|and)\b|或者|[.!,，。；;?？]/iu.test(mask(operand))) return undefined;
    if (lookback) return {kind:'last_week',title};
    if (!boundary) return undefined;
    const evidence = fold(raw.slice(boundary.index + boundary[0].length));
    if (/^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|(?:周|星期|礼拜)[一二三四五六日天])$/iu.test(evidence)) return undefined;
    const date=readCopyDate(evidence,clock);
    return date ? {kind:'named',title,date} : undefined;
}

// 缺少完整关系时也保留前提，不能用默认时间或空档冒充原时段。
function parseReuse(text: string, clock: CopyClock): ReuseSlotIntent | undefined {
    const raw=normalized(text).replace(/[.。!！?？]+$/u,''), plain=mask(raw);
    if (explicitCopy.test(plain) || !originalClock.test(plain) || !newCalendar.test(plain)) return undefined;
    const explicitNew=enCreate.test(raw) || zhCreate.test(raw) ||
        /\b(?:can|could|would) you (?:please )?(?:add|create|schedule|book|record|put|pop|stick)\b|\bif (?:not|it isn't (?:there|listed|already scheduled))\s*,?\s*(?:please )?(?:create|add|schedule|book)\b/iu.test(plain);
    if (!explicitNew) return undefined;
    if (linkedEffects.test(plain) || /^(?:do not|don['’]t|never|不要|不用|别)/iu.test(plain)) return {blocked:true};
    const en=enRelation.exec(plain), relation=en || zhRelation.exec(plain);
    if (!relation) return {};
    const head=raw.slice(0,relation.index).replace(/,?\s*(?:and\s+)?(?:put|have|make)\s+it\s+(?:to\s*)?$|,?\s*and\s*$/iu,'').trim();
    const event=targetDetails(head,clock), source=sourceDetails(raw.slice(relation.index+relation[0].length),clock);
    return {event,source,startOnly:Boolean(relation[1] || en?.[2])};
}

// 继续追问仍沿用前一轮的源证明。明确另起的动作和一般日历查询不激活这项等待。
export function reuseSlotForDecision(text: string, state: ShortTermState, clock: CopyClock): ReuseSlotIntent | undefined {
    const current=parseReuse(text,clock);
    if (current) return current;
    const raw=normalized(text), plain=mask(raw);
    if (explicitCopy.test(plain) || readRequest.test(plain) || independentActions(raw,originalClock.test(plain)).size) return undefined;
    const turns=state.conversation_context?.turns || [], now=Date.parse(clock.now ?? "");
    for (const turn of turns.slice().reverse()) {
        if (!turn.time) break;
        const age = now - Date.parse(turn.time);
        if (!pendingTypes.has(turn.actionType) || !(age>=0 && age<pendingAge)) break;
        const earlier=parseReuse(turn.text,{...clock,now:turn.time});
        if (earlier) {
            const lookup=/\b(?:use (?:your|the) tools?|look (?:it |that )?up|search(?: for)? (?:it|the original)|check (?:the|my) calendar)\b|(?:请|麻烦)?(?:用|通过)工具(?:查|找|核对)|请(?:查|核对)(?:一下)?(?:原来|刚才|上一场)/iu.test(plain);
            return {...earlier,source:lookup ? earlier.source : undefined,continuation:true};
        }
    }
}

// 只读和退出可以保留。新建、更新、确认和计划必须先核实原始时间关系。
export function isUnverifiedReuseAction(action: CalendarAction): boolean {
    if (action.type==='compose_turn') return action.actions.some(isUnverifiedReuseAction);
    return /^(?:create_|confirm_|update_|propose_schedule$|plan_range$|request_delete_event)/u.test(action.type) && (!("confirmed" in action) || action.confirmed !== false);
}

// 上一轮等待原时段时，另建的明确指令只授权相同类型；含糊确认不解锁旧预览。
export function blocksUnprovenReuseWrite(action: CalendarAction, text: string, state: ShortTermState, clock: CopyClock): boolean {
    const last = state.conversation_context?.turns?.at(-1);
    if (!last?.time) return false;
    const age = Date.parse(clock.now ?? "") - Date.parse(last.time);
    if (!pendingTypes.has(last?.actionType) || !(age>=0 && age<pendingAge)) return false;
    const raw=normalized(text), kinds=independentActions(raw,originalClock.test(mask(raw)));
    return unprovenCalendarMutation(action,kinds) ||
        ['propose_schedule','plan_range'].includes(action.type) && !kinds.has('create');
}
