// 微信组合交代只从用户原文提取操作类别；模型和既有工具负责识别对象、校验日期及执行。
import type { ShortTermState } from '../state/index.js';
import type { CalendarToolName } from '../tool-contract/schemas.js';
import { draftPeriodEvidence, validClarifyWindow, type ClarifyEventDraft } from './clarify-draft.js';

type CompoundIntent = 'create' | 'update' | 'todo' | 'read';
type CompoundActionCount = CompoundIntent | 'pending';
type OpenGroupMember = {
    id: string;
    title?: string;
    date?: string;
    missing: string[];
    evidence: string;
    preferredWindow?: ClarifyEventDraft['preferredWindow'];
};
export type OpenGroup = { members: OpenGroupMember[] } | { ambiguous: true; titles: Array<string | undefined> };
type ToolArguments = {
    steps?: Array<{ toolName: string; arguments?: ToolArguments }>;
    updates?: unknown[];
    events?: unknown[];
    continuationId?: string;
    createDraft?: ClarifyEventDraft;
} & ClarifyEventDraft;
type ClockVerifier = (draft: Record<string, unknown>, evidence: string) => boolean;

const update = /\b(?:move|reschedule|shift|push|postpone|rename|extend|shorten|update|change)\b|(?:改|挪|移|调|调整|换|推)(?:到|成|为|至)|推迟|延后|顺延|改期|改(?:一下)?时间|(?:往|向)(?:后|前)(?:挪|移|推)|提前(?=到|至|\s*(?:半|[零一二两三四五六七八九十\d]+)\s*(?:个?小时|分钟|刻钟))/iu;
const create = /\b(?:schedule|book|create|add|arrange|set up|put .+? (?:on|in) (?:my|the) calendar)\b|新建|新增|另建|再加|另加|另约|再约|另外约|安排|(?:约|定|订|排|添|记|加|补)(?:上|下)?(?:一?[个场次节堂项趟笔条]|一(?=份|段))|加到(?:我|日历)|记一下/iu;
const todo = /\b(?:add (?:a |the )?to-?do|make a note|note down)\b|(?:记(?:个|下|一条)?待办|加入待办|加个待办)/iu;
const read = /\b(?:show|list|look up|check (?:my|the) (?:agenda|calendar))\b|(?:查一下|查查|列出|看看.{0,6}(?:安排|日程))/iu;
const unsafe = /\b(?:unless|if|instead|or|don't|not|cancel|delete|invite|email|send|copy|repeat)\b|(?:如果|要是|否则|或者|不要|不用|取消|删除|先别|复制|重复|邀请|转发)/iu;
const modifier = /(?:\b(?:add|change|update|set)\b.{0,25}\b(?:note|description|location|participant|attendee|notification|reminder|title|duration|colour|color)s?\b|(?:加|改|补|设).{0,8}(?:备注|参会人|参与人|地点|地址|标题|标签|提前提醒|通知))/iu;
const conditional = /\b(?:after (?:it|that|the|my)|before (?:it|that|the|my)|in its place)\b|(?:在它|结束后|挪空的|空出来的|同一时段|原时段)/iu;
const split = /[;；。！!\n]+|(?:[,，、]\s*)?(?:\b(?:and then|and also|and|also|separately|then)\b|另外|顺便|然后|接着|同时|还有|还要|以及|并且|并(?=把|将|安排|新建|挪|改)|(?<=，|,)\s*(?=再|把|请|帮我|给我|另|新建|新增))/iu;
const reminderChange = /(?:提前|到点|准时).{0,10}提醒|(?:加|添|记|设|改|调).{0,6}(?:提醒|闹钟|通知)/u;

// 隐去引号内的活动名，避免把名称中的动作或连接词误认为另一项授权。
function visible(text: string): string {
    return text.normalize('NFKC').replace(/「[^」]*」|“[^”]*”|"[^"]*"|‘[^’]*’/gu, ' 事项 ');
}
// 筛选具有明确日程动作的分句；歧义和条件交代照旧交给一般决策流程。
export function compoundIntents(text: string): CompoundIntent[] {
    const raw = visible(text);
    if (unsafe.test(raw) || conditional.test(raw) || modifier.test(raw) || reminderChange.test(raw)) return [];
    const parts = raw.split(split).filter(s => s.trim());
    const kinds: CompoundIntent[] = [];
    for (const part of parts) {
        const kind = todo.test(part) ? 'todo' : update.test(part) ? 'update' : create.test(part) ? 'create' : read.test(part) ? 'read' : undefined;
        if (kind) kinds.push(kind);
    }
    // 更新工具只提供“改旧场次并新建”的组合回执。其他组合保留原有分派能力。
    if (kinds.includes('update') && (!kinds.includes('create') || kinds.some(k=>k!=='create' && k!=='update'))) return [];
    return kinds.length >= 2 && kinds.length <= 4 ? kinds : [];
}
// 只从当前草案识别称呼。省略类别后缀时仍需完整主名称，起始动词必须紧跟具体钟点。
function pendingLabel(text: string, title?: string): string | undefined {
    if (!title) return;
    const name=title.trim().normalize('NFKC').toLowerCase();
    const opening=/(?:点(?:半|一刻|三刻|整|[零一二两三四五六七八九十\d]{1,3}分?)?|:\d{2})\s*开([\p{Script=Han}]{1,12}?)[吧啊哈。.!！]*$/u.exec(text);
    // 句首已经点名时保留那个名称，让原来的“开课、开场”结尾按时间标记处理。
    if (opening && name.includes(opening[1]) && !text.slice(0,opening.index).includes(name)) return '开'+opening[1];
    if (name.length>=2 && text.includes(name)) return name;
    const short=name.replace(/(?:会议|课程|活动|预约|课|会)$/u,'');
    if (short!==name && /^[\p{Script=Han}]{2,}$/u.test(short) && text.includes(short)) return short;
}

// 整组重放前核对原话。简称或起始关键词出现在多处时，不猜它指向哪一项。
function continuesDraft(text: string, title: string | undefined, source: string): boolean {
    const clean=text.trim().normalize('NFKC').toLowerCase();
    const label=pendingLabel(clean,title);
    if (label) {
        const original=source.normalize('NFKC').toLowerCase();
        const key=label.startsWith('开') && !title?.normalize('NFKC').toLowerCase().includes(label) ? label.slice(1) : label;
        if (!key || original.indexOf(key)<0 || original.indexOf(key)!==original.lastIndexOf(key)) return false;
    }
    return temporalReply(clean,label);
}

// 用户只补时间时才恢复上一轮完整请求；任意新的动词、取消或问题都会中断自动承接。
function temporalReply(text: string, title?: string): boolean {
    let raw=text.normalize('NFKC').trim().toLowerCase();
    const subject=title?.normalize('NFKC').trim().toLowerCase();
    if (subject && subject.length>=2 && raw.includes(subject)) raw=raw.replace(subject,'').replace(/(?:那场|这场|安排在|的时间|starts? at)/giu,'');
    // 只去掉钟点前后的起始标记。结束时刻、条件和新的动作仍须交回正常决策。
    raw=raw.replace(/^\s*(?:从|开始时间是|开始时间定在)/u,'')
        .replace(/(?:开始|开场|开课)(?=\s*[吧啊哈。.!！,，]*$)/u,'');
    raw=raw.replace(/(\d)(?=am\b|pm\b|st\b|nd\b|rd\b|th\b)/giu,'$1 ');
    if (!raw || !/[0-9零一二两三四五六七八九十天周点午晚日号月]|today|tomorrow|tonight|day|noon|midnight/i.test(raw) || raw.length>140 || /[?？]/u.test(raw) || !/[\d年月日号周星期点时分天今明后早晚上下中午半刻一二三四五六七八九十]|\b(?:today|tomorrow|noon|midnight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.test(raw)) return false;
    const residue=raw.replace(/\b(?:today|tomorrow|tonight|next|this|in|the|of|on|at|for|to|and|from|until|it'?s|would|be|please|both|same|day|morning|afternoon|evening|noon|midnight|am|pm|a\.m\.|p\.m\.|hours?|minutes?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|st|nd|rd|th)\b/giu,'')
        .replace(/星期|礼拜|两个都|两场都|都放在|都定在|都是|同一天|时间是|定在|放在|小时|分钟|钟头|凌晨|上午|下午|中午|晚上|明早|明晚|明天|今天|后天|下周|这周|下个|本周|早上|大后天|就按|就定|就是|好的|可以|[年月日号周天点钟时分秒刻半整一二两三四五六七八九十零〇上下早晚午就吧的在是都到至啊哈]/gu,'')
        .replace(/[\d\s.,，。:：/\-–—!！]+/gu,'');
    return !residue;
}
// 只读取最新一次尚未写入的追问，过日、拒绝、查询打断和多个待补对象都不借用旧授权。
export function compoundContinuation(text: string, state: ShortTermState, now?: string, timezone = 'Asia/Shanghai') {
    const context=state.conversation_context, last=context?.turns?.at(-1), items=context?.pending || [];
    if (!context || !last?.time || items.length!==1 || state.pending_conflict || state.pending_resolution || state.pending_delete || state.pending_plan || state.pending_schedule?.options?.length) return;
    const item=items[0], time=new Date(now || Date.now()), opened=new Date(last.time);
    if (!item || item.status || item.confirmationExpired || ['hold','review'].includes(item.responseMode ?? '') || !item.missing?.every(m=>['date','startTime','endTime','timePeriod'].includes(m)) || !item.missing.length || !Number.isFinite(opened.getTime()) || time<opened) return;
    const local=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});
    if (!Number.isFinite(time.getTime()) || local.format(time)!==local.format(opened)) return;
    const origin=context.turns.find(turn=>'ctx:'+turn.id===item.id);
    if (!origin || origin.actionType!=='clarify' || origin.status!=='complete') return;
    if (['hold','review'].includes(state.pending_clarification?.responseMode ?? '')) return;
    const current=state.pending_clarification?.createDraft;
    if (current && (['title','date','startTime'] as const).some(field=>current[field]!==undefined && current[field]!==item.draft?.[field])) return;
    const title=item.draft?.title;
    if (!continuesDraft(text,title,origin.text)) return;
    const turns=context.turns.slice(context.turns.indexOf(origin));
    // 只要中途有一步可能已执行，就不能把整段原话当作新的未办事项。
    if (turns.some(turn=>turn.actionType!=='clarify' || turn.status!=='complete' || turn.changes?.length ||
        turn.operations?.some(op=>op.calendarChanged || op.ok===false || op.type!=='clarify') ||
        !turn.time || !Number.isFinite(Date.parse(turn.time)) || Date.parse(turn.time)>time.getTime() ||
        local.format(new Date(turn.time))!==local.format(time) ||
        turn!==origin && !continuesDraft(turn.text,title,origin.text))) return;
    const kinds=compoundIntents(origin.text);
    const source=[origin.text,...turns.slice(1).map(turn=>turn.text),text].join('\n');
    // 旧追问可能只有原话和缺项；分句明确时也能保留全文，让模型理解没有固定动词的事项。
    const raw=visible(origin.text), pieces=raw.split(split).filter(part=>part.trim().length>=3);
    const separated=!unsafe.test(raw) && !conditional.test(raw) && !modifier.test(raw) && !reminderChange.test(raw) && pieces.length>=2 && pieces.length<=4;
    if ((kinds.length || separated) && source.length<=2000) return {id:item.id,kinds,source};
}
// 用工具合同的实际行数核对覆盖范围，避免只做最后听见的一件事。
export function compoundCoverage(kinds: readonly CompoundIntent[], name: string, args: ToolArguments): boolean {
    if (!kinds.length || ['assistant.clarify','assistant.scope_decline','assistant.dismiss_context'].includes(name)) return true;
    const selected: CompoundActionCount[] = [];
    const collect = (tool: string, value: ToolArguments = {}) => {
        if (tool==='assistant.compose_turn') { for (const step of value.steps || []) collect(step.toolName,step.arguments); return; }
        if (tool==='calendar.update_and_create_events') { for (const _ of value.updates || []) selected.push('update'); for (const _ of value.events || []) selected.push('create'); return; }
        if (tool==='calendar.create_and_clarify') { for (const _ of value.events || []) selected.push('create'); selected.push('pending'); return; }
        if (tool==='calendar.create_events') { for (const _ of value.events || []) selected.push('create'); return; }
        const byTool: Partial<Record<CalendarToolName, CompoundActionCount>> = {'calendar.create_event':'create','calendar.create_reminder':'create','calendar.update_event':'update','assistant.remember_todo':'todo','assistant.remind_todo':'todo','calendar.list_events':'read','assistant.review_agenda':'read','assistant.clarify':'pending'};
        const kind = byTool[tool as CalendarToolName];
        if (kind) selected.push(kind);
    };
    collect(name,args);
    const remaining=kinds.slice();
    for (const kind of selected.filter(k=>k!=='pending')) {
        const index=remaining.indexOf(kind);
        if (index<0) return false;
        remaining.splice(index,1);
    }
    return remaining.length===0 || remaining.every(k=>k==='create') && selected.filter(k=>k==='pending').length===remaining.length;
}
// 已执行过部分步骤时，只从各步的待补编号取未办草案，不把已写入的原话重新提交。
export function openGroupReply(text: string, state: ShortTermState, now?: string, timezone = 'Asia/Shanghai'): OpenGroup | undefined {
    const context=state.conversation_context, pending=context?.pending, last=context?.turns?.at(-1);
    if (!last?.time || !pending?.length || !['compose_turn','create_and_clarify'].includes(last.actionType) || last.status!=='complete') return;
    if (state.pending_conflict || state.pending_resolution || state.pending_delete || state.pending_plan || state.pending_schedule?.options?.length) return;
    const start=Date.parse(last.time), end=Date.parse(now || new Date().toISOString());
    if (!Number.isFinite(start) || end<start || end-start>86400000) return;
    const local=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});
    if (local.format(start)!==local.format(end)) return;
    const rows=pending.filter(item=>(item.id==='ctx:'+last.id || item.id.startsWith('ctx:'+last.id+':'))
        && !item.status && !item.confirmationExpired && !['hold','review'].includes(item.responseMode ?? '')
        && item.missing?.length && item.missing.every(k=>['date','startTime','endTime','timePeriod'].includes(k))
        && typeof item.draft?.title==='string' && item.draft.title.trim());
    if (!rows.length || rows.length!==pending.length || rows.length>4) return;
    const clean=text.trim().normalize('NFKC').toLowerCase();
    const named=rows.flatMap(row=>{
        const label=pendingLabel(clean,row.draft.title);
        return label ? [{row,label,i:clean.indexOf(label)}] : [];
    }).sort((a,b)=>a.i-b.i);
    let requested: Array<{ row: typeof rows[number]; evidence: string; label?: string }>;
    if (named.length) {
        if (named[0].i>8) return;
        if (named.some(({i},k)=>k && i<named[k-1].i+named[k-1].label.length)) {
            // 名称重叠时不选取其中一项，尤其不能让简称代替两个不同的待补编号。
            if (!temporalReply(clean,named[0].label)) return;
            return {ambiguous:true,titles:rows.map(row=>row.draft.title)};
        }
        requested=named.map(({row,i,label},k)=>({row,label,evidence:clean.slice(k===0?0:i,named[k+1]?.i)}));
        if (requested.some(({label,evidence})=>!temporalReply(evidence,label))) return;
    } else {
        if (!temporalReply(clean)) return;
        const all=/两个都|两场都|都(?:是|放|在|定|按|改)?|\b(?:both|all)\b/iu.test(clean);
        if (rows.length>1 && !all) return {ambiguous:true,titles:rows.map(r=>r.draft.title)};
        requested=rows.map(row=>({row,evidence:clean}));
    }
    return {members:requested.map(({row,evidence})=>({
        id:row.id,title:row.draft.title,date:row.draft.date,missing:row.missing,evidence,
        ...(!row.draft.unqualifiedStartTime && !row.missing.includes('timePeriod') && validClarifyWindow(row.draft.preferredWindow)
            ? {preferredWindow:row.draft.preferredWindow} : {})
    }))};
}
// 与会话层一样，只能从本事项继承粗时段。用户明确另说时段时先核对本轮原话。
function matchesMemberClock(member: OpenGroupMember, patch: ClarifyEventDraft, hasTime: ClockVerifier): boolean {
    const explicit=/凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚/u;
    if (!member.preferredWindow || explicit.test(member.evidence))
        return hasTime(patch,member.evidence);
    try {
        draftPeriodEvidence(member.preferredWindow,patch,member.evidence);
        return true;
    } catch { return false; }
}
// 在模型选中工具时校验每个编号和已知字段。时间证据跟随对应草案，不能互借。
export function coversOpenGroup(group: OpenGroup | undefined, tool: string, parameters: ToolArguments, hasTime?: ClockVerifier): boolean {
    if (!group || !("members" in group)) return true;
    if (tool==='assistant.scope_decline' || tool==='assistant.clarify') return true;
    const steps=tool==='assistant.compose_turn'?parameters.steps:[{toolName:tool,arguments:parameters}];
    if (!Array.isArray(steps) || steps.length!==group.members.length) return false;
    const used=new Set();
    for (const step of steps) {
        if (!['calendar.create_event','calendar.create_reminder','assistant.clarify'].includes(step?.toolName)) return false;
        const args=step.arguments || {}, member=group.members.find(m=>m.id===args.continuationId);
        if (!member || used.has(member.id)) return false;
        used.add(member.id);
        const patch=args.createDraft || args;
        if (patch.title && patch.title!==member.title) return false;
        if (patch.date && member.date && !member.missing.includes('date') && patch.date!==member.date) return false;
        if (patch.startTime && member.missing.includes('startTime') && hasTime && !matchesMemberClock(member,patch,hasTime)) return false;
    }
    return true;
}
