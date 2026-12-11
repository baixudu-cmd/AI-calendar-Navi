// 从保存的业务记录筛出仍需要提示的追问，供总览和早晚报使用。
import type { ClarifyEventDraft } from '../contract/clarify-draft.js';
import type { ClarificationMode } from '../contract/clarification-mode.js';
import { normalizeConversation } from '../state/conversation.js';
import { isWorkflowQuestion } from '../state/pending-context.js';
import type { ShortTermState } from '../state/index.js';

export type OverviewQuestion = {
  missing: string[];
  draft: ClarifyEventDraft;
  responseMode?: ClarificationMode;
  status?: 'uncertain';
};

// 读取有界上下文保存的原始记录，仍兼容只保存单项草案的旧状态。
export function overviewPendingQuestions(state: ShortTermState, today?: string): OverviewQuestion[] {
  const pending = (normalizeConversation(state.conversation_context)?.pending || []).filter(item => canPrompt(item, today));
  if (pending.length) return pending;
  const saved = state.pending_clarification;
  if (!saved) return [];
  const fallback = { missing: saved.missing, draft: saved.createDraft || {}, responseMode: saved.responseMode };
  return canPrompt(fallback, today) ? [fallback] : [];
}

// 未知结果保留核对提示，匿名的流程问题和已过日期的普通追问不再催问。
function canPrompt(item: OverviewQuestion, today: string | undefined): boolean {
  if (item.status === 'uncertain') return true;
  if (isWorkflowQuestion(item) || ![item.draft.title, item.draft.location].some(value => typeof value === 'string' && value.trim())) {
    return false;
  }
  const lastDate = isDateText(item.draft.endDate) ? item.draft.endDate : isDateText(item.draft.date) ? item.draft.date : undefined;
  return !(isDateText(today) && lastDate && lastDate < today);
}

// 日期来自用户时区内的业务日，校验无效日期后才做比较。
function isDateText(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value;
}
