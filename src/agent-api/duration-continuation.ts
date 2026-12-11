// 保存时长比较的原始条件，区分继续核对和独立改期。
import { normalizeDurationTool, type DurationSelector } from '../contract/duration-tool.js';
import type { CalendarAction } from '../contract/index.js';
import type { ShortTermState } from '../state/index.js';
import type { ContextEventCandidate } from '../state/business-resolution.js';

export type DurationHold = {text: string; now: string; timezone: string; choice?: true; sourceTime?: string; selector?: DurationSelector};
// 用户要求按条件选场改期时，会话保存原条件；后续泛指或要求重查不能降级成任意一场。
const explicitEdit = /^(?:(?:请|麻烦你?|帮我)\s*)*(?:把|将|修改|调整|改期)|^(?:(?:please|can you|could you|would you)\s+)*(?:move|shift|change|reschedule|postpone|delay|advance)\s/iu;
const referent = /^(?:it|that (?:one|event|meeting)|meeting|event|conference|那(?:个|场|次)|会议|日程|安排|那场会)$/iu;
const namedNew = /^(?:(?:请|麻烦你?|帮我)\s*)*(?:新建|新增|添加|记录|安排)|^(?:(?:please|can you)\s+)*(?:add|create|schedule|book)\s/iu;
const clear = /^(?:算了|不用改了|先不改了|取消这次(?:改期|调整)|never mind|forget (?:it|that)|cancel (?:this|the) (?:change|rescheduling))[。.!！]?$/iu;
const read = new Set(['list_events','review_agenda','conversation_reply','analyze_schedule','daily_briefing']);
const explicitRead = /(?:今天|明天|周[一二三四五六日天]|星期|下周|本周|日历|日程).*(?:什么|安排|有空|还有|几点)|\b(?:what|which|when|where)\b.*\b(?:today|tomorrow|on (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/iu;

// 这份状态只保留用户原话和当时的业务时钟，不能保存模型给出的日程编号或写入参数。
export function validDurationHold(input: unknown): DurationHold | undefined {
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    const value = input as Record<string, unknown>;
    if (!value || typeof value.text!=='string' || !value.text || value.text.length>2000 ||
        typeof value.now!=='string' || !Number.isFinite(Date.parse(value.now)) || typeof value.timezone!=='string' || value.timezone.length>100) return;
    const selector = normalizeDurationTool(value.selector);
    return {text:value.text,now:value.now,timezone:value.timezone,...(value.choice===true&&{choice:true as const,...(typeof value.sourceTime === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value.sourceTime)&&{sourceTime:value.sourceTime})}),...(selector&&{selector})};
}

// 必须由新交代中的明确名称解除未核实的筛选条件；“让你自己查”沿用原提问。
export function durationContinuation(hold: DurationHold | undefined, text: string, action?: CalendarAction) {
    if (!hold) return;
    if (clear.test(text.trim())) return {dismiss:true};
    // 并列场次只认展示后的有效选择，不能让模型把“先留着”猜成一次独立改期。
    if (hold.choice && action?.type==='update_event' && !/(?:改[到成至为]|挪[到至]|移[到至]|调[到至]|提前|推迟|延后|往[前后]|\b(?:earlier|later|by|to)\b)/iu.test(text))
        return {repeat:true};
    const title = action?.type === 'update_event' && action.target.kind === 'event_query' && action.target.title;
    if (action?.type==='update_event' && title && explicitEdit.test(text) && !referent.test(title) && text.toLowerCase().includes(title.toLowerCase()))
        return {independent:true};
    if (action?.type==='create_event' && namedNew.test(text) && text.includes(action.event?.title)) return {independent:true};
    if (action && read.has(action.type) && explicitRead.test(text)) return {read:true};
    return {repeat:true};
}

// 只接受用户明确点出的展示编号或唯一名称，不能从模型提出的目标反推用户选择。
const choiceNumber=/^(?:我选|选|就|改|挪|调|选中|就选|还是)?第([一二三四五六七八1-8])(?:个|次|场|项|条)(?:吧|就好)?$/u;
const namePrefix=/^(?:(?:麻烦你?|请|帮我)?(?:把|将|改|挪|调|调整|移动|就选|我选|就|选|我说的是|我指的是))?/u;
const nameSuffix=/(?:的|那一?场|这一?场)?(?:挪|改|调|移动|调整)?(?:一下|就好|吧)?$/u;
const keepSuffix=/(?:保持原样|照旧|照常|不变|不改|别动|不要动|不动)$/u;
const choiceFold = (value: string) => value.normalize('NFKC').trim().toLowerCase();

// 名称省略后半截时仅接受有区分度且能唯一定位的前缀，不能只凭类别选一场。
function uniqueName(source: string, candidates: readonly ContextEventCandidate[]) {
    const name=source.replace(nameSuffix,'').trim().replace(/^[“「"](.+)[”」"]$/u,'$1');
    if (name.length<2 || /^(?:会议|安排|日程|活动|临时|个人|这场|那场|开会|都要|全部|其他|前面|后面|上午|下午|晚上)$/u.test(name)) return;
    const matches=candidates.filter(item=>choiceFold(item.title)===name ||
        /^[\p{Script=Han}]{2,}$/u.test(name) && choiceFold(item.title).startsWith(name));
    if (matches.length===1) return matches[0];
}

// “改甲，乙不动”中的保留对象也必须指向另一场，省略无关指代不能代为决定。
function selectDurationCandidate(source: string, candidates: readonly ContextEventCandidate[]) {
    const parts=choiceFold(source).replace(/[。.!！]+$/u,'').split(/[,;。]/u).map(part=>part.trim());
    if (!parts[0] || parts.length>2 || /[?？]|别|不|取消|删除|如果|假如|是否|能否|要是|如何|怎么|能不能|吗|或者|还是说/u.test(parts[0])) return;
    const ordinal=choiceNumber.exec(parts[0]);
    const chosen=ordinal ? candidates[(+ordinal[1] || '一二三四五六七八'.indexOf(ordinal[1])+1)-1] :
        uniqueName(parts[0].replace(namePrefix,''),candidates);
    if (!chosen) return;
    if (parts.length===2) {
        if (!keepSuffix.test(parts[1])) return;
        const unchanged=uniqueName(parts[1].replace(keepSuffix,''),candidates);
        if (!unchanged || unchanged.ref===chosen.ref) return;
    }
    return chosen;
}

// 用户上次确实看过同一组候选才允许选择，过期后不把旧编号应用到新排名。
export function durationChoice(hold: DurationHold | undefined, text: string, snapshot: ShortTermState, now: string) {
    if (!hold?.choice) return;
    const pending=snapshot.pending_resolution,last=snapshot.conversation_context?.turns.at(-1);
    if (!pending || pending.kind!=='target' || pending.status || pending.candidates.length<2 ||
        pending.createdAt!==last?.time || last?.status!=='complete' || last.actionType!=='clarify' ||
        pending.expiresAt<=Date.parse(now) || Date.parse(now)<Date.parse(hold.now) ||
        pending.candidates.some(candidate=>!last.assistantText?.includes(candidate.title))) return {stale:true as const};
    return {candidates:pending.candidates,chosen:selectDurationCandidate(text,pending.candidates)};
}
