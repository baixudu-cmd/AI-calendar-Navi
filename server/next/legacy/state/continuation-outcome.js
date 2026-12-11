// 成功创建、实际转存待办或明确取消才结束；失败和未知结果不能冒充已经处理完。
export function continuationPendingAfterOutcome(pending, id, result) {
    if (!id)
        return pending;
    if (result.ok && (result.calendarChanged || ['seed_lite', 'create_conflict_cancel', 'dismiss_context'].includes(result.actionType)))
        return pending.filter(item => item.id !== id);
    if (!result.ok && result.calendarChanged)
        return pending.map(item => item.id === id ? { ...item, status: 'uncertain' } : item);
    return pending;
}
// 只更新本次引用的事项，冲突确认继续绑定原追问，其他待补事项保持原样。
export function settleContinuationOutcome(state, id, result) {
    if (!id)
        return;
    const snapshot = state.snapshot(), context = snapshot.conversation_context;
    if (context)
        state.update({ conversation_context: { ...context, pending: continuationPendingAfterOutcome(context.pending, id, result) } });
    if (result.actionType === 'create_conflict' && snapshot.pending_conflict)
        state.update({ pending_conflict: { ...snapshot.pending_conflict, continuationId: id } });
}
