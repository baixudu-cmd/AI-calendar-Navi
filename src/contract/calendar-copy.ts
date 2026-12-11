// 复制授权来自用户原话、会话中的未完成请求和本轮时区，不接收模型猜出的日期或日程编号。
import { readCopyDate, type CopyClock } from './copy-date.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import type { ConversationTurn } from '../state/conversation.js';
import type { ShortTermState } from '../state/index.js';
import type { CalendarAction } from './index.js';

type CopyCategory = 'event' | 'meeting' | 'appointment';
type CopyWindow = 'morning' | 'afternoon' | 'evening';
type CopyDateTime = { date: string; startTime?: string };

export type CalendarCopySource = {
    title?: string;
    date?: string;
    startTime?: string;
    timeWindow?: CopyWindow;
    category?: CopyCategory;
    candidateOnly?: boolean;
    recentEnded?: boolean;
    previous?: boolean;
    verified?: Pick<FeishuCalendarEvent, 'id' | 'title' | 'start' | 'end'>;
};

type CopyDestination = { destination?: string; destinationStartTime?: string; nextWeekSameTime?: boolean };

export type CalendarCopyIntent = CopyDestination & {
    source?: CalendarCopySource;
    blocked?: boolean;
    invalidDestination?: boolean;
    needsSource?: boolean;
    externalNotSent?: boolean;
};

type MutationKind = 'create' | 'update' | 'delete';

const copyStart = /^(?:(?:please|also|just)\s+|(?:can|could|would) you\s+|i (?:want|need|would like) you to\s+)*(?:copy|duplicate|clone|make (?:me )?a copy of)(?=\s)|^(?:(?:请|可以|能否|能不能|麻烦|帮我|我想)\s*)*(?:(?:把|将)(?=.{1,160}(?:复制|拷贝))|(?:复制|拷贝)(?!件|品|了|过))/iu;
const quotes = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu;
const conditions = /\b(?:if|unless|once|provided that|only after|after|until|before|whether|without|except|instead of)\b|如果|假如|只有|等到|等.{0,20}同意|除非|否则|前提|以后才|后再|之前|除去|不要|别(?:复制|拷贝)|先别/u;
const coordination = /\b(?:and (?:then )?(?:invite|notify|send|ask|e-?mail|cancel|delete|move|schedule|create|add)|same (?:invitees|attendees|participants)|with all (?:the )?(?:invitees|attendees|participants))\b|(?:并|再|然后|同时)(?:发|约|邀|通知|删除|取消|修改)|相同参会人|保留(?:邀请|参会人)|连带.{0,10}(?:提醒|参会人)/u;
const relativeReplyMaxAge = 15 * 60_000;
const timedCopyEn = /^(?:(?:the|my)\s+)?(this|today|yesterday)(?:['’]s)?\s+(morning|afternoon|evening)(?:['’]s)?\s+(event|meeting|appointment|session)(?:\s+(.{1,100}))?$/u;
const timedCopyZh = /^(今天|昨天|明天)(上午|早上|下午|晚上)(?:的|这场|那场|这项|那项)?(.{0,60}?)(日程|会议|活动|预约)$/u;
const sameTimeNextWeek = /^(?:(?:at )?(?:the )?same time next week|next week (?:at )?(?:the )?same time|下周的?(?:同一|相同|同样)(?:时间|钟点|时段)|下周(?:时间|钟点|时段)不变)$/u;
const sourceWindows: Partial<Record<string, CopyWindow>> = {上午:'morning',早上:'morning',下午:'afternoon',晚上:'evening'};
const sourceKinds: Partial<Record<string, CopyCategory>> = {日程:'event',活动:'event',会议:'meeting',预约:'appointment'};
const recentEndedEn = /^(?:(?:my|the)\s+)?(?:last|most recent|latest)\s+(?:(?:finished|completed|ended)\s+(event|meeting|appointment)|(event|meeting|appointment)\s+(?:that )?(?:just )?(?:finished|ended))$/u;
const recentEndedZh = /^(?:我)?(?:最近(?:一次|一场)?结束的|刚(?:刚)?结束的)(?:那(?:场|次|项)|一(?:场|次|项))?(日程|会议|活动|预约)?$/u;
const previousSource = /^(?:(?:this|that|the same)(?: (?:one|event|meeting|appointment))?|the (?:one|event|meeting|appointment) we just (?:discussed|confirmed)|(?:刚(?:才|刚)(?:确认|看|说)的)?[这那](?:一)?(?:场|件|项|次)(?:会|会议|日程|活动|预约)?)$/u;
const explicitClock = String.raw`(?:[01]\d|2[0-3]):[0-5]\d`;
const clockThenDate = new RegExp(String.raw`^(?:at\s+)?(${explicitClock})\s+on\s+(.+)$`, 'iu');
const dateThenClock = new RegExp(String.raw`^(.+?)\s+at\s+(${explicitClock})$|^(.+?[日号])\s*(${explicitClock})$`, 'iu');
const copyPendingActions = new Set(['copy_needs_destination','copy_needs_source']);
const continueCopy = /\b(?:same|original) (?:time|slot)\b|\b(?:no|not have|don['’]t have) (?:any )?(?:more|other|further) (?:information|details)\b|\buse (?:your|the) tools? to (?:find|look up|search for|check)\b|(?:同一|相同|同样|原(?:来|定|先)的)(?:时间|钟点|时段)|(?:没有|没|不知道)(?:更|其它|其他|具体|完整)?.{0,5}(?:信息|细节|原日期|名称)|(?:请|你)?(?:用|通过)工具(?:查|找|核对)|(?:继续|再)(?:查|找|核对)/iu;
const proceedCopy = /^(?:(?:yes|ok(?:ay)?|sure)[,，]?\s*)?(?:please\s+)?(?:go ahead|do (?:it|that)|proceed|carry on)|^(?:好(?:的)?[,，]?\s*)?(?:按(?:刚才|原先|你说的).{0,9}办|照办|就这么办|就按这个|那就这样)|^(?:好|好的|可以|确认|ok|yes|okay)[。.!！]?$/iu;

// 未明确类型时只按日程类别回读，不能给不明标题猜类型。
function copyCategory(category: string | undefined): CopyCategory {
    return sourceKinds[category ?? ''] ?? (category === 'meeting' || category === 'appointment' ? category : 'event');
}

// 先规范化用户原话，再屏蔽标题里的命令形词语。
function rawText(value: unknown): string { return typeof value === 'string' ? value.normalize('NFKC').trim() : ''; }
function outsideQuotes(text: string): string { return text.replace(quotes, match => ' '.repeat(match.length)); }
function fold(value: unknown): string { return rawText(value).toLowerCase().replace(/\s+/gu, ' '); }

// 仅识别实际复制指令的起始位置，标题或说明里的「复制」不触发动作。
export function hasCalendarCopyCommand(text: string) { return copyStart.test(outsideQuotes(rawText(text))); }

// 把整条交代中的前置条件保留到复制核验，不能只检查已拆出的日程分句。
export function copyHasPrerequisite(text: string) { return conditions.test(outsideQuotes(rawText(text)).toLowerCase()); }

// 日期必须占据完整的角色字段。复用现有日期计算和星期交叉核对。
function dateFrom(text: string, clock: CopyClock) {
    return readCopyDate(fold(text),clock);
}

// 日期和钟点都必须属于这一段，不能从标题或另一段拾取时间。
function explicitDateTime(value: string, clock: CopyClock): CopyDateTime | undefined {
    const date = dateFrom(value,clock);
    if (date) return {date};
    const timeFirst = clockThenDate.exec(value.trim());
    const dateFirst = timeFirst ? undefined : dateThenClock.exec(value.trim());
    const day = timeFirst?.[2] || dateFirst?.[1] || dateFirst?.[3];
    const startTime = timeFirst?.[1] || dateFirst?.[2] || dateFirst?.[4];
    const calendarDay = day && dateFrom(day,clock);
    return calendarDay ? {date:calendarDay,startTime} : undefined;
}

// 明确说下周同一时间时，目标星期要等源场次回读后才能确定。
function copyDestination(value: string, clock: CopyClock): CopyDestination | undefined {
    if (sameTimeNextWeek.test(fold(value))) return {nextWeekSameTime:true};
    const absolute = value.trim().replace(/^(?:(?:at\s+)?(?:the\s+)?same time\s+(?:on\s+)?|(?:按|照)(?:原来|原定|同一)的?(?:时间|钟点|时段)\s*)/iu, '')
        .replace(/(?:\s*,?\s*(?:and\s+)?keep(?:ing)?\s+(?:everything|the time)\s+(?:the\s+)?same|,?\s+(?:at|keeping|with)\s+(?:the )?same time|\s*(?:[，,]\s*)?(?:时间不变|用原时间|保持原时段|(?:同一|相同|同样)(?:时间|钟点|时段)))$/iu, '');
    const when = explicitDateTime(absolute,clock);
    return when ? {destination:when.date,...(when.startTime && {destinationStartTime:when.startTime})} : undefined;
}

// 有明确日期和时段的指代可以启动读取。只有类型也能核对时才允许选场。
function timedCopySource(text: string, clock: CopyClock): CalendarCopySource | undefined {
    const value = fold(text);
    const en = timedCopyEn.exec(value), match = en || timedCopyZh.exec(value);
    if (!match) return undefined;
    const [,day,timeWindow,a,b] = match;
    const category = en ? a : b;
    const description = en ? b : a;
    const date = dateFrom(day === 'this' ? 'today' : day, clock);
    return date ? {date,timeWindow:sourceWindows[timeWindow] || timeWindow as CopyWindow,category:copyCategory(category),
        ...(description && {candidateOnly:true})} : undefined;
}

// 读取标题和显式来源日期。保留原题名，只有从或在等分隔词外的日期可收窄范围。
function parseSource(value: string, clock: CopyClock): CalendarCopySource | undefined {
    const text = value.trim().replace(/^(?:the|my)\s+/iu, '');
    const folded = fold(text);
    const latest = recentEndedEn.exec(folded) || recentEndedZh.exec(folded);
    if (latest) return {recentEnded:true,category:copyCategory(latest[1] || latest[2])};
    if (previousSource.test(fold(value))) return {previous:true};
    const timed = timedCopySource(text, clock);
    if (timed) return timed;
    const masked = outsideQuotes(text);
    const connector = /(?<=\s)(?:(?:that|which)\s+(?:took place|happened|started|starts|was|is)|on|from)(?=\s)|从/iu.exec(masked);
    const headDate = /^(.{1,20}?)的/u.exec(masked);
    let title = text;
    let when: CopyDateTime | undefined;
    if (connector) {
        const evidence = text.slice(connector.index + connector[0].length);
        if (/^\s*(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|(?:周|星期|礼拜)[一二三四五六日天])\s*$/iu.test(evidence))
            return undefined;
        when = explicitDateTime(evidence.trim().replace(/^on\s+/iu,''), clock);
        if (!when) return undefined;
        title = text.slice(0, connector.index).trim();
    } else if (headDate) {
        if (/^(?:周|星期|礼拜)[一二三四五六日天]$/u.test(headDate[1].trim())) return undefined;
        when = explicitDateTime(headDate[1], clock);
        if (when) title = text.slice(headDate[0].length);
    }
    title = title.replace(/^(?:event|meeting|appointment|session)\s+(?=["“'「『])/iu,'');
    title = title.replace(/^["“'「『]|["”'」』]$/gu, '').trim();
    if (!title || title.length > 160 || /^(?:it|that|this|the original|original|这场|那场|这个|那个|原来的)$/iu.test(title) ||
        /[。!?！？;；\n]/u.test(outsideQuotes(text))) return undefined;
    return {title,...when};
}

// 分开原场次与新日期。遇到含条件、额外改动或无法核对的时间，保留原来两份状态。
function parseCopyText(text: string, clock: CopyClock): CalendarCopyIntent | undefined {
    const value = rawText(text).replace(/[。.!！?？]+$/u, '');
    const masked = outsideQuotes(value), start = copyStart.exec(masked);
    if (!start) return undefined;
    if (copyHasPrerequisite(value) || coordination.test(masked.toLowerCase())) return {blocked:true};
    const after = value.slice(start[0].length), afterMasked = masked.slice(start[0].length);
    const english = /^[a-z]/iu.test(start[0]);
    const directions = english ? [...afterMasked.matchAll(/(?<=\s)(?:to|for)(?=\s)/giu)] : undefined;
    const to = directions ? directions.find(part=>copyDestination(after.slice(part.index+part[0].length),clock)) || directions[0] :
        [...afterMasked.matchAll(/(?:复制|拷贝)?(?:到|至)/gu)].at(-1);
    const original = to ? after.slice(0, to.index) : after.replace(/(?:再)?(?:复制|拷贝)(?:一份)?$/u, '');
    const source = parseSource(original, clock);
    const destinationText = to ? after.slice(to.index + to[0].length).trim() : '';
    const destination = copyDestination(destinationText,clock);
    return {source,...destination,invalidDestination:Boolean(destinationText && !destination)};
}

// 候选与选择使用同一行的已读事实。标题里的换行不能伪造其他候选。
export function copyCandidateLine(event: Pick<FeishuCalendarEvent, "start" | "title">) {
    const start = event.start.slice(0,16).replace(/[^0-9: -]/g,'');
    return `${start} ${event.title.replace(/\s+/gu,' ').trim()}`;
}

// 选择必须指向前一轮实际显示、完整读回的候选，不能靠历史回复猜编号。
function selectedCopyCandidate(last: ConversationTurn, text: string) {
    if (last.actionType !== 'copy_needs_source' || last.status !== 'complete') return undefined;
    const query = last.queries?.at(-1), lines = new Set(last.assistantText?.split('\n') || []);
    if (!query?.ok || !query.complete || query.purpose !== 'validation') return undefined;
    const choice = fold(text.replace(/^\s*(?:就|选|use\s+)/iu,'').replace(/[。.!！]+$/u,''));
    const events = last.facts?.filter(event=>query.eventIds.includes(event.id) && lines.has(copyCandidateLine(event)) &&
        (choice===fold(event.title) || choice===fold(copyCandidateLine(event))));
    return events?.length===1 ? events[0] : undefined;
}

// 退出复制线程也要按原话证明具体动作。“另建”不能给改期授权。
export function independentActions(text: string, continuation: boolean): Set<MutationKind> {
    const kinds = new Set<MutationKind>();
    const parts=text.replace(quotes,' @title ').split(/[,.，。;；!?！？\n—–]/u);
    for (const part of parts) {
        const clause=fold(part).replace(/^(?:(?:please|actually|instead|just|separately|also)\s+|(?:can|could|would) you\s+|(?:请|麻烦|帮我|还是|另外)\s*)*/iu,'');
        const edit=/^(move|reschedule|cancel|delete|update|change)\s+(.+)/iu.exec(clause);
        const chinese=/^(?:(?:把|将)\s*(.+?)\s*(改期|挪到|移到|删掉|取消|改成|改到)|(?:取消|删除)\s*(.+))/u.exec(clause);
        const subject=edit?.[2].split(/\s+(?:from|to|at|by|back|forward|earlier|later|instead|tomorrow|today)\b/iu)[0] || chinese?.[1] || chinese?.[3];
        if (subject && !/^(?:it|(?:the|my|that|this) (?:original(?: meeting|event)?|one|meeting|event|appointment|copy|request)|(?:原来(?:的)?|刚才(?:的)?)?[这那](?:个|场|项)(?:会|会议|日程|活动)?|它)$/iu.test(subject.trim()) &&
            !/\b(?:copy|duplication|request)\b|复制|拷贝|这次请求/iu.test(clause)) {
            kinds.add(/^(?:cancel|delete)\b|^(?:取消|删除)|(?:删掉|取消)$/iu.test(edit?.[1] || chinese?.[2] || clause) ? 'delete' : 'update');
        }
        const add=/^(?:(?:schedule|create|book|add|remind me|set (?:a|my) reminder)\s+\S|(?:安排|提醒我|设(?:置)?提醒|另建|另排|新建|新增)\s*\S)/iu;
        if (add.test(clause) && !continuation) kinds.add('create');
    }
    return kinds;
}

// 只有当前仍在复制追问，含糊的短答才需要这层写入保护。
function pendingCopyTurn(state: ShortTermState, clock: CopyClock) {
    const last=state.conversation_context?.turns?.at(-1);
    if (!last?.time) return undefined;
    const age = Date.parse(clock.now ?? "") - Date.parse(last.time);
    return copyPendingActions.has(last?.actionType) && age>=0 && age<relativeReplyMaxAge ? last : undefined;
}

// 即使语言线索没命中，旧复制追问也不能给普通改期、删除或创建授权。
export function unprovenCalendarMutation(action: CalendarAction, kinds: ReadonlySet<MutationKind>): boolean {
    const unproven = (value: CalendarAction): boolean => {
        if (value.type==='compose_turn') return value.actions.some(unproven);
        if (/^create_/u.test(value.type)) return !kinds.has('create');
        if (value.type==='update_and_create_events') return !kinds.has('update') || !kinds.has('create');
        if (value.type==='update_event') return !kinds.has('update');
        if (/^request_delete_event/u.test(value.type)) return !kinds.has('delete');
        return /^(?:confirm_delete|confirm_create|confirm_schedule|confirm_plan)$/u.test(value.type) && (!("confirmed" in value) || value.confirmed !== false);
    };
    return unproven(action);
}

export function blocksUnprovenCopyWrite(action: CalendarAction, text: string, state: ShortTermState, clock: CopyClock): boolean {
    const raw=rawText(text);
    return Boolean(pendingCopyTurn(state,clock)) && unprovenCalendarMutation(action,independentActions(raw,continueCopy.test(outsideQuotes(raw))));
}

// 查到的候选可以承接前几轮仍在追问的同一条复制，遇到其他已处理事项或过期记录即停止。
function copyThreadRequest(state: ShortTermState, clock: CopyClock): CalendarCopyIntent | undefined {
    const now = Date.parse(clock.now ?? "");
    for (const turn of [...(state.conversation_context?.turns || [])].reverse()) {
        if (!turn.time) break;
        const age = now - Date.parse(turn.time);
        if (!copyPendingActions.has(turn.actionType) || !(age>=0 && age<relativeReplyMaxAge)) break;
        const request = parseCopyText(turn.text,{...clock,now:turn.time});
        if (request) return request;
    }
}

// 只承接刚发出的复制追问。新明确日期可补到同一已核对原场次，普通简写不激活旧请求。
export function calendarCopyRequest(text: string, state: ShortTermState, clock: CopyClock): CalendarCopyIntent | undefined {
    const current = parseCopyText(text, clock);
    if (current) return current;
    const last = pendingCopyTurn(state,clock);
    if (!last) return;
    const plain = outsideQuotes(rawText(text));
    const continuation = continueCopy.test(plain) || proceedCopy.test(plain);
    if (independentActions(rawText(text),continuation).size) return;
    const destination = copyDestination(rawText(text).replace(/^(?:就|改为|定在|放在)\s*|^(?:on|to)\s+/iu, '')
        .replace(/(?:吧|就行|[。.!！?？])+$/u, ''), clock);
    const event = selectedCopyCandidate(last,text);
    if (!continuation && !destination && !event) return;
    if (copyHasPrerequisite(text)) return {blocked:true};
    const original = copyThreadRequest(state,clock);
    if (event && (original?.destination || original?.nextWeekSameTime)) return {...original,source:{verified:event}};
    if (last.actionType==='copy_needs_destination' && last.status==='complete' && destination && original?.source)
        return {source:original.source,...destination};
    if (continuation && original?.source?.timeWindow && (original.destination || original.nextWeekSameTime))
        return {...original,source:{...original.source,candidateOnly:true}};
    return {needsSource:true};
}

// 只拆出明确排在复制之后的一条独立代发；从动条件或多人邀请仍不可写入。
export function calendarCopyForDecision(text: string, state: ShortTermState, clock: CopyClock): CalendarCopyIntent | undefined {
    const raw = rawText(text), masked = outsideQuotes(raw);
    const following = masked.split(/[,，;；]|\bthen\b|再(?:帮我)?(?=复制|拷贝)/iu);
    if (following.length>1 && /^(?:after|once|if|when|unless|before)\b|^(?:如果|要是|等|先)/iu.test(masked) &&
        following.slice(1).some(clause=>hasCalendarCopyCommand(clause))) return {blocked:true};
    const send = /(?:\s+and\s+(?:then\s+)?|[,，;；]\s*|\s*(?:然后|并且|另外)\s*)(?<tail>(?:let\s+[^.!?;]{1,65}\s+know\s+(?:via|by)\s+(?:email|text|message)|(?:notify|e-?mail|message|text)\s+[^.!?;]{1,100})|(?:给|向).{1,26}?(?:发邮件|发消息|发短信|通知))\s*[。.!！]?$/iu.exec(masked);
    if (send && hasCalendarCopyCommand(raw) && !copyHasPrerequisite(raw) &&
        !/\b(?:and|or|before|then|unless)\b|并且|然后|同时|先|之前/iu.test(send.groups?.tail ?? '')) {
        const parsed = calendarCopyRequest(raw.slice(0,send.index),state,clock);
        if (parsed && !parsed.blocked) return {...parsed,externalNotSent:true};
    }
    return calendarCopyRequest(text,state,clock);
}
