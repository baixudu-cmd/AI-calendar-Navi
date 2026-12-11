// 用已送达的晚报锚定一条待办，过期或被用户更新后交回会话处理。
const REVIEW_WINDOW_MS = 86_400_000;

// 只认当前会话送达后的输入，并保留现有未结束的确认或近期用户交代。
export async function resolveEveningTodoReview(repository, scope, sessionId, state, acceptedAt) {
  if (Object.keys(state).some(key => key.startsWith('pending_') && !key.endsWith('_seed_items') && state[key])) return;
  const current = Date.parse(acceptedAt);
  if (!Number.isFinite(current)) return;
  const lastTurn = state.conversation_context?.turns?.at(-1);
  return repository.transaction(scope, async tx => {
    const review = (await tx.get('core_todo_review', sessionId))?.data;
    const shown = Date.parse(review?.shownAt);
    if (!Number.isFinite(shown) || shown > current || current - shown > REVIEW_WINDOW_MS ||
        Date.parse(lastTurn?.time) > shown || Date.parse(state.active_todo?.recordedAt) > shown) return;
    const todos = (await tx.get('core_user', 'todos'))?.data;
    const item = Array.isArray(todos) && todos.find(todo => todo.seedId === review.seedId && todo.status !== 'shelved');
    if (!item || item.lastEveningReviewAt !== review.shownAt || Date.parse(item.updatedAt) > shown) return;
    return {
      seedId: item.seedId, title: item.title, recordedAt: review.shownAt,
      ...(item.targetDate ? { targetDate: item.targetDate } : {}),
      ...(item.startTime ? { startTime: item.startTime } : {}),
      ...(item.reminderAt ? { reminderAt: item.reminderAt } : {}),
      ...(lastTurn?.id ? { afterTurnId: lastTurn.id } : {}),
    };
  });
}
