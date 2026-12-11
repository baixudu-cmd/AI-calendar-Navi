import { reconcileChoiceQuestions, isScheduleChoiceQuestion } from './choice-clarification.js';
import { reconcileCompletedClarifications } from './completed-clarifications.js';
// 工具选择、查询范围与操作确认属于当前流程，缺少创建草案时不能当成新事项。
export function isWorkflowQuestion(value) {
    if (!value || !Array.isArray(value.missing))
        return false;
    if (isScheduleChoiceQuestion(value))
        return true;
    const draft = (value.draft || value.createDraft);
    if (draft && ['title', 'date', 'startTime', 'unqualifiedStartTime'].some(key => typeof draft[key] === 'string' && draft[key]))
        return false;
    return Array.isArray(value.missing) && value.missing.length > 0 && value.missing.every(field => ['target', 'patch', 'confirmed', 'briefingType', 'optionNumber', 'operation', 'timeAdjustment', 'query', 'range', 'itemNumber', 'itemChanges', 'group', 'intent'].includes(field));
}
// 恢复、模型输入和早晚报共用这一规则，不改历史、不修改任何日历或提醒。
export function reconcilePendingContext(state, now) {
    const next = reconcileCompletedClarifications(reconcileChoiceQuestions(state)), context = next.conversation_context;
    if (context && Array.isArray(context.pending))
        next.conversation_context = { ...context, pending: context.pending.filter(item => item?.status === 'uncertain' || !isWorkflowQuestion(item)) };
    const instant = now ? Date.parse(now) : NaN;
    if (Number.isFinite(instant)) {
        if (next.pending_memory && next.pending_memory.expiresAt <= instant)
            delete next.pending_memory;
        if (next.pending_resolution?.status !== 'uncertain' && next.pending_resolution && next.pending_resolution.expiresAt <= instant)
            delete next.pending_resolution;
    }
    if (next.pending_clarification?.missing.every(field => field === 'confirmed') && isWorkflowQuestion(next.pending_clarification) && ![next.pending_delete, next.pending_conflict, next.pending_schedule, next.pending_plan, next.pending_memory].some(Boolean))
        delete next.pending_clarification;
    return next;
}
// 普通讨论过期不等于执行结果已经核对；只保留阻止重复执行所需的未知记录。
export function retainUncertainContext(state) {
    const next = {}, receipts = Array.isArray(state.turn_receipts) ? state.turn_receipts.filter(item => item.status !== 'complete') : [];
    if (receipts?.length)
        next.turn_receipts = receipts;
    if (state.pending_resolution?.status === 'uncertain')
        next.pending_resolution = state.pending_resolution;
    if (state.pending_plan && state.pending_plan.status !== 'draft')
        next.pending_plan = state.pending_plan;
    const context = state.conversation_context, pending = Array.isArray(context?.pending) ? context.pending.filter(item => item.status === 'uncertain') : [];
    if (context && (pending.length || receipts?.length || next.pending_resolution || next.pending_plan)) {
        const { discussion: _discussion, ...history } = context;
        next.conversation_context = { ...history, pending };
    }
    return next;
}
