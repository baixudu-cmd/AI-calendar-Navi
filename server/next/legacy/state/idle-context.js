import { isWorkflowQuestion, reconcilePendingContext } from './pending-context.js';
import { normalizeConversation } from './conversation.js';
import { expiredOf } from './conversation-records.js';
// 过期授权转为不能执行的公开草案记录，禁止恢复旧确认入口。
export function expireIdleConfirmations(state, now) {
    const next = { ...state }, expiredAt = new Date(now).toISOString();
    const context = normalizeConversation(state.conversation_context) || { version: 1, turns: [], pending: [], partial: false };
    const expired = [...(context.expiredConfirmations || [])];
    if (state.pending_delete) {
        const draft = state.pending_delete;
        expired.push({ kind: 'delete', expiredAt, items: 'items' in draft ? draft.items : [draft] });
    }
    if (state.pending_conflict) {
        const action = state.pending_conflict.action;
        expired.push({ kind: 'conflict', expiredAt, items: action.type === 'create_events' ? action.events : [action.event] });
    }
    if (state.pending_schedule)
        expired.push({ kind: 'schedule', expiredAt, items: state.pending_schedule.options.flatMap(option => option.items) });
    if (state.pending_image_draft)
        expired.push({ kind: 'image', expiredAt, items: [state.pending_image_draft] });
    if (state.pending_clarification?.missing.includes('confirmed')) {
        const clarification = state.pending_clarification;
        expired.push({ kind: 'clarification', expiredAt, items: clarification.createDraft ? [clarification.createDraft] : [] });
        if (!context.pending.some(p => p.missing.includes('confirmed')) && clarification.createDraft)
            context.pending.push({ id: `expired:${now}`, question: clarification.question, missing: [...clarification.missing], draft: clarification.createDraft, sourceText: context.turns.at(-1)?.text || '旧草案等待重新核对', confirmationExpired: true });
        delete next.pending_clarification;
    }
    context.pending = context.pending.map(p => p.missing.includes('confirmed') ? { ...p, confirmationExpired: true } : p);
    context.confirmationExpiredAt = expiredAt;
    context.expiredConfirmations = expiredOf(expired);
    const normalized = normalizeConversation(context);
    if (normalized)
        next.conversation_context = normalized;
    delete next.pending_delete;
    delete next.pending_conflict;
    delete next.pending_schedule;
    delete next.pending_image_draft;
    delete next.last_event;
    delete next.recent_event_items;
    delete next.briefing_items;
    if (next.pending_clarification && isWorkflowQuestion(next.pending_clarification))
        delete next.pending_clarification;
    return reconcilePendingContext(next, new Date(now).toISOString());
}
