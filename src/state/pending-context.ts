// 恢复、模型输入和早晚报共用待补事项筛选及未知结果保留规则。
import { reconcileChoiceQuestions, isScheduleChoiceQuestion } from './choice-clarification.js';
import { reconcileCompletedClarifications } from './completed-clarifications.js';
import type {ClarifyEventDraft} from '../contract/index.js';
import type {ShortTermState} from './index.js';

const WORKFLOW_FIELDS = new Set([
  'target','patch','confirmed','briefingType','optionNumber','operation','timeAdjustment',
  'query','range','itemNumber','itemChanges','group','intent',
]);
const EVENT_FIELDS = ['title','date','startTime','unqualifiedStartTime'] as const;

// 工具选择和操作确认属于本轮流程，缺少创建草案时不能当成新事项。
export function isWorkflowQuestion(value:{
  missing?:unknown;
  draft?:ClarifyEventDraft;
  createDraft?:ClarifyEventDraft;
}|undefined):boolean {
  if(!value || !Array.isArray(value.missing)) return false;
  if(isScheduleChoiceQuestion(value)) return true;
  const draft = value.draft || value.createDraft;
  if(draft && EVENT_FIELDS.some(key => typeof draft[key] === 'string' && draft[key])) return false;
  return value.missing.length > 0 && value.missing.every(field => WORKFLOW_FIELDS.has(field));
}

// 只在能确定历史事项已完成或旧确认失效时清理上下文。
export function reconcilePendingContext(state:ShortTermState, now?:string):ShortTermState {
  const next = reconcileCompletedClarifications(reconcileChoiceQuestions(state));
  const context = next.conversation_context;
  if(context && Array.isArray(context.pending)){
    next.conversation_context = {
      ...context,
      pending:context.pending.filter(item => item?.status === 'uncertain' || !isWorkflowQuestion(item)),
    };
  }
  const instant = now ? Date.parse(now) : NaN;
  if(Number.isFinite(instant)){
    if(next.pending_memory && next.pending_memory.expiresAt <= instant) delete next.pending_memory;
    if(next.pending_resolution && next.pending_resolution.status !== 'uncertain' && next.pending_resolution.expiresAt <= instant)
      delete next.pending_resolution;
  }
  const clarification = next.pending_clarification;
  if(clarification?.missing.every(field => field === 'confirmed') && isWorkflowQuestion(clarification) &&
    ![next.pending_delete,next.pending_conflict,next.pending_schedule,next.pending_plan,next.pending_memory].some(Boolean))
    delete next.pending_clarification;
  return next;
}

// 讨论过期不能视作执行结果已经核对，继续保留用于防重放的未知记录。
export function retainUncertainContext(state:ShortTermState):ShortTermState {
  const next:ShortTermState = {};
  const receipts = state.turn_receipts?.filter(item => item.status !== 'complete') || [];
  if(receipts.length) next.turn_receipts = receipts;
  if(state.pending_resolution?.status === 'uncertain') next.pending_resolution = state.pending_resolution;
  if(state.pending_plan && state.pending_plan.status !== 'draft') next.pending_plan = state.pending_plan;
  const context = state.conversation_context;
  if(context){
    const pending = context.pending.filter(item => item.status === 'uncertain');
    if(pending.length || receipts.length || next.pending_resolution || next.pending_plan){
      const {discussion:_discussion,...history} = context;
      next.conversation_context = {...history,pending};
    }
  }
  return next;
}
