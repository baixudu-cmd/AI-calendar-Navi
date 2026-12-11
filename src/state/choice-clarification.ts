// 根据工具合同识别待选方案，并避免把旧选择入口当成独立事项。
import type {ShortTermState} from './index.js';

const CHOICE_FIELDS = new Set(['optionNumber','itemNumber','itemChanges']);

// 问题正文和用户措辞不授予选择旧方案的权限。
export function isScheduleChoiceQuestion(value:{missing?:unknown}|undefined):boolean {
  const missing = value?.missing;
  return Array.isArray(missing) && missing.includes('optionNumber') && missing.every(field => CHOICE_FIELDS.has(field));
}

// 保留真实推荐和未知写入，只移除已经有专门入口或已经失效的选择问题。
export function reconcileChoiceQuestions(state:ShortTermState):ShortTermState {
  const next = {...state};
  const context = state.conversation_context;
  if(context && Array.isArray(context.pending)){
    next.conversation_context = {
      ...context,
      pending:context.pending.filter(item => item?.status === 'uncertain' || !isScheduleChoiceQuestion(item)),
    };
  }
  if(next.pending_clarification && isScheduleChoiceQuestion(next.pending_clarification) && !next.pending_schedule?.options.length)
    delete next.pending_clarification;
  return next;
}
