// 组合动作按逐项真实结果结束待补事项，不能由整轮成功或失败替代单项事实。
import type {ShortTermStateStore} from './index.js';
import type {CalendarAgentResponse} from '../agent-api/types.js';
import type {ConversationPending} from './conversation.js';

// 成功创建、实际转存待办或明确取消才结束这条待补事项。
export function continuationPendingAfterOutcome(
  pending:ConversationPending[],
  id:string|undefined,
  result:Pick<CalendarAgentResponse,'ok'|'calendarChanged'|'actionType'>
):ConversationPending[]{
  if(!id) return pending;
  if(result.ok && (result.calendarChanged || ['seed_lite','create_conflict_cancel','dismiss_context'].includes(result.actionType)))
    return pending.filter(item => item.id !== id);
  if(!result.ok && result.calendarChanged)
    return pending.map(item => item.id === id ? {...item,status:'uncertain'} : item);
  return pending;
}
// 只更新指定的当前事项；不建立新授权或改动其他待补对象。
export function settleContinuationOutcome(state:ShortTermStateStore,id:string|undefined,result:Pick<CalendarAgentResponse,'ok'|'calendarChanged'|'actionType'>){
  if(!id) return;
  const snapshot = state.snapshot();
  const context = snapshot.conversation_context;
  if(context) state.update({conversation_context:{...context,pending:continuationPendingAfterOutcome(context.pending,id,result)}});
  if(result.actionType === 'create_conflict' && snapshot.pending_conflict)
    state.update({pending_conflict:{...snapshot.pending_conflict,continuationId:id}});
}
