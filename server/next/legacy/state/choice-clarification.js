// 只识别工具合同里的方案选择缺项，不根据问题正文或用户措辞猜测。
export function isScheduleChoiceQuestion(value) {
    return Array.isArray(value?.missing) && value.missing.includes('optionNumber') && value.missing.every(field => ['optionNumber', 'itemNumber', 'itemChanges'].includes(field));
}
// 保留真实推荐及未知写入，只移除重复的选择入口和已失去推荐的问题。
export function reconcileChoiceQuestions(state) {
    const next = { ...state }, context = state.conversation_context;
    if (context && Array.isArray(context.pending))
        next.conversation_context = { ...context, pending: context.pending.filter(item => item?.status === 'uncertain' || !isScheduleChoiceQuestion(item)) };
    if (next.pending_clarification && isScheduleChoiceQuestion(next.pending_clarification) && !next.pending_schedule?.options.length)
        delete next.pending_clarification;
    return next;
}
