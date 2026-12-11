// 持久会话沿用既有确认与讨论期限，重启和迁移不能延长原确认资格。
export function effectiveSessionState(modules, session, now) {
  // 恢复和只读总览共用状态规范，旧选择问题不能在简报里变成新事项。
  const raw = session?.state || {}, state = modules.conversation?.reconcilePendingContext ? modules.conversation.reconcilePendingContext(raw, now) : raw;
  const idle = modules.idle, limits = modules.conversationLimits?.CONVERSATION_LIMITS;
  if (!idle || !limits || !Object.keys(state).length) return state;
  const current = Date.parse(now), savedAt = session.savedAt;
  if (!Number.isSafeInteger(current)) throw Error('会话时钟无效');
  // 缺少活动时间不能推定旧确认仍有效，讨论信息继续保留。
  if (!Number.isSafeInteger(savedAt) || savedAt < 0 || savedAt > current + 300000) return idle.expireIdleConfirmations(state, current);
  const elapsed = current - savedAt;
  if (elapsed >= limits.discussionRetentionMs) return modules.conversation?.retainUncertainContext ? modules.conversation.retainUncertainContext(state) : {};
  return elapsed >= limits.confirmationIdleMs ? idle.expireIdleConfirmations(state, current) : state;
}
