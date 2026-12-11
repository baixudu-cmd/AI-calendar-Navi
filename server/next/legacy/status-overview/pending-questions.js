import { normalizeConversation } from '../state/conversation.js';
import { isWorkflowQuestion } from '../state/pending-context.js';
// 使用保存的有界业务记录，不让模型输入预算影响摘要计数；旧单项状态仍可兼容。
export function overviewPendingQuestions(state, today) {
    const pending = (normalizeConversation(state.conversation_context)?.pending || []).filter(item => canPrompt(item, today));
    if (pending.length)
        return pending;
    const saved = state.pending_clarification;
    if (!saved)
        return [];
    const fallback = { missing: saved.missing, draft: saved.createDraft || {}, ...(saved.responseMode ? { responseMode: saved.responseMode } : {}) };
    return canPrompt(fallback, today) ? [fallback] : [];
}
// 未知写入必须保留核对；普通追问没有可辨识事项，或明确日期已过时，不再主动催问。
function canPrompt(item, today) {
    if (item.status === 'uncertain')
        return true;
    if (isWorkflowQuestion(item) || ![item.draft.title, item.draft.location].some(value => typeof value === 'string' && value.trim().length > 0))
        return false;
    const lastDate = isDateText(item.draft.endDate) ? item.draft.endDate : isDateText(item.draft.date) ? item.draft.date : undefined;
    return !(isDateText(today) && lastDate && lastDate < today);
}
// 只比较真实日历日期；调用方传入个人时区的今天，不能从UTC时刻截取日期代替。
function isDateText(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
        return false;
    const instant = Date.parse(value + 'T00:00:00Z');
    return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value;
}
