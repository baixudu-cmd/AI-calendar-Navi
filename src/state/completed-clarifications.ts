// 只用已核实的创建回执关闭历史追问，其他待补项保留。
import { normalizeConversation, type ConversationFact, type ConversationPending, type ConversationTurn } from './conversation.js';
import type {ShortTermState} from './index.js';
import { hasStartTimeEvidence } from '../tool-contract/time-evidence.js';
import { CLOCK_INTERPRETATION_POLICY } from '../config/clock-policy.js';
// 对象键顺序不影响影子草案比较，数组次序和字段内容仍须完全一致。
function stable(value:unknown):unknown {
    if (Array.isArray(value))
        return value.map(stable);
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
    return value;
}
// 显式时刻使用原证据；旧裸钟点只有唯一候选符合当前时间政策时才可用于核对。
function provedClock(item:ConversationPending):string|undefined {
    const draft = item.draft, source = item.sourceText;
    if (draft.startTime)
        return hasStartTimeEvidence(draft, source) ? draft.startTime : undefined;
    const clock = draft.unqualifiedStartTime;
    if (!clock)
        return undefined;
    const hour = Number(clock.slice(0, 2)), candidates = [...new Set([clock, ...(CLOCK_INTERPRETATION_POLICY.colloquialAfternoonHours.includes(hour) ? [String(hour + 12).padStart(2, '0') + clock.slice(2)] : [])])];
    const matched = candidates.filter(startTime => hasStartTimeEvidence({ startTime, startTimeEvidence: draft.startTimeEvidence }, source));
    return matched.length === 1 ? matched[0] : undefined;
}
// 真正的创建回执必须满足已交代字段；提醒事实未保存在会话快照中时不能推定提醒已完成。
function matches(item:ConversationPending,event:ConversationFact,clock:string):boolean {
    const draft = item.draft;
    if (!draft.date || event.start !== draft.date + ' ' + clock || !draft.title && !draft.location)
        return false;
    if (draft.title && draft.title !== event.title || draft.location && draft.location !== event.location)
        return false;
    if (draft.notes !== undefined && draft.notes !== event.notes)
        return false;
    if (draft.endTime && event.end !== (draft.endDate || draft.date) + ' ' + draft.endTime)
        return false;
    if (draft.endDate && !event.end?.startsWith(draft.endDate + ' '))
        return false;
    if (draft.durationMinutes !== undefined)
        return false;
    return true;
}
// 后来的追问可能更新了旧草案，缺少逐版本证明时保留，不能用先前创建吞掉新交代。
function clarification(turn:ConversationTurn):boolean {
    return ['clarify', 'create_and_clarify'].includes(turn.actionType) || !!turn.operations?.some(item => item.type === 'clarify');
}
// 只结束有原文沿用、顺序和唯一成功创建证明的普通追问；历史原文及未知记录全部保留。
export function reconcileCompletedClarifications(state:ShortTermState):ShortTermState {
    const raw = state.conversation_context;
    const context = normalizeConversation(raw);
    if (!raw || !context?.pending.length)
        return state;
    const proposed: Array<{item:ConversationPending;eventKey:string}> = [];
    for (const item of context.pending) {
        if (item.status === 'uncertain' || item.responseMode === 'hold' || item.responseMode === 'review' || item.draft.reminderMinutes !== undefined || item.draft.reminderAtStart || item.missing.some(field => /reminder/i.test(field)))
            continue;
        const origin = context.turns.findIndex(turn => item.id === 'ctx:' + turn.id || item.id.startsWith('ctx:' + turn.id + ':'));
        if (origin < 0 || !item.sourceText.trim())
            continue;
        const versions = context.turns.map((turn, index) => ({ turn, index })).filter(({ turn, index }) => index >= origin && clarification(turn) && turn.text === item.sourceText);
        if (versions.length !== 1)
            continue;
        const clock = provedClock(item);
        if (!clock)
            continue;
        const lastQuestion = context.turns.reduce((last, turn, index) => clarification(turn) ? index : last, versions[0].index);
        const found: Array<{eventKey:string}> = [];
        for (const [index, turn] of context.turns.entries())
            if (index > lastQuestion && turn.status === 'complete' && turn.text.includes(item.sourceText))
                for (const change of turn.changes || [])
                    if (change.kind === 'create' && change.after && matches(item, change.after, clock))
                        found.push({ eventKey: turn.id + ':' + change.after.id });
        if (found.length === 1)
            proposed.push({ item, eventKey: found[0].eventKey });
    }
    const completed = proposed.filter(value => proposed.filter(other => other.eventKey === value.eventKey).length === 1).map(value => value.item);
    if (!completed.length)
        return state;
    const ids = new Set(completed.map(item => item.id)), next = { ...state, conversation_context: { ...raw, pending: raw.pending.filter(item => !ids.has(item.id)) } };
    const shadow = state.pending_clarification;
    if (shadow && completed.some(item => JSON.stringify(stable(item.draft)) === JSON.stringify(stable(shadow.createDraft || {})) && JSON.stringify([...item.missing].sort()) === JSON.stringify([...shadow.missing].sort())))
        delete next.pending_clarification;
    return next;
}
