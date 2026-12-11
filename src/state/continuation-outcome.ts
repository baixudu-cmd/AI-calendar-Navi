// 组合动作按逐项真实结果结束待补事项，不能由整轮成功或失败替代单项事实。
import type {ShortTermStateStore} from './index.js';
import type {CalendarAgentResponse} from '../agent-api/types.js';
// 只更新指定的当前事项；不建立新授权或改动其他待补对象。
export function settleContinuationOutcome(state:ShortTermStateStore,id:string|undefined,result:CalendarAgentResponse){if(!id)return;const snapshot=state.snapshot(),context=snapshot.conversation_context;if(!context)return;if(result.ok&&result.calendarChanged)state.update({conversation_context:{...context,pending:context.pending.filter(p=>p.id!==id)}});else if(!result.ok&&result.calendarChanged)state.update({conversation_context:{...context,pending:context.pending.map(p=>p.id===id?{...p,status:'uncertain'}:p)}});if(result.actionType==='create_conflict'&&snapshot.pending_conflict)state.update({pending_conflict:{...snapshot.pending_conflict,continuationId:id}});}
