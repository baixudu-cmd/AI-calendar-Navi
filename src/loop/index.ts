// 本地决策闭环：entry -> decision -> contract -> state，不执行任何外部工具。

import {getPreparedToolMetadata,setPreparedToolMetadata} from "../state/prepared-tool.js";
import {resolveClarifyDraft} from "../contract/clarify-draft.js";
import { protectIncomingMessage, type IncomingMessage } from "../entry/index.js";
import { type CalendarAction, type ContractResult, type EventDraft, normalizeDecision } from "../contract/index.js";
import { decideNextAction, type DecisionClient } from "../decision/index.js";
import { type ShortTermStateStore } from "../state/index.js";
import { buildConversationContext } from "../state/conversation.js";

export type DecisionLoopResult =
  | { ok: true; action: CalendarAction; continuationId?: string; timeEvidence?: string; evidenceSourceText?:string }
  | { ok: false; reason: "entry_rejected"; message: string }
  | { ok: false; reason: "contract_rejected"; message: string; failureFamily?:"tool_schema" };

export type DecisionLoopInput = {
  message: IncomingMessage;
  inputOrigin?: "image_text";
  state: ShortTermStateStore;
  decisionClient: DecisionClient;
  seenMessageIds?: ReadonlySet<string>;
  now?: string;
  timezone?: string;
  secretaryContext?:import("../secretary-memory/index.js").SecretaryContext;
};

// 串联本地决策链路；这里只有合同结果，不写飞书、不回微信。
export async function runDecisionLoop(input: DecisionLoopInput): Promise<DecisionLoopResult> {
  const protectedInput = protectIncomingMessage(input.message, input.seenMessageIds);
  if (!protectedInput.ok) {
    return { ok: false, reason: "entry_rejected", message: protectedInput.message };
  }

  const rawDecision = await decideNextAction(input.decisionClient, {
    text: protectedInput.message.text,
    inputOrigin: input.inputOrigin,
    state: input.state.snapshot(),
    secretaryContext:input.secretaryContext,
    now: input.now,
    timezone: input.timezone,
  });

  if (rawDecision && typeof rawDecision === "object" && ["__malformed_model_output__", "__tool_schema_rejected__"].includes(String((rawDecision as { action?: unknown }).action))) {
    return { ok: false, reason: "contract_rejected", ...((rawDecision as {action:string}).action==="__tool_schema_rejected__"?{failureFamily:"tool_schema" as const}:{}), message: "我没能准确整理这些日程，本次没有写入日历。请补充事项或时间后重新提交。" };
  }

  const contractResult = normalizeDecision(rawDecision);
  if (!contractResult.ok) {
    return { ok: false, reason: "contract_rejected", message: contractResult.message };
  }

  // 拒绝请求不能继承旧草稿，也不能清理或覆盖已有会话状态。
  if (contractResult.action.type === "scope_decline") return { ok: true, action: contractResult.action };

  const metadata = rawDecision as { conversationContinuationId?: string; conversationTimeEvidence?: string; conversationToolCall?: boolean };
  const prepared=rawDecision&&typeof rawDecision==='object'?getPreparedToolMetadata(rawDecision):undefined;
  const continuationId = metadata.conversationContinuationId||prepared?.continuationId;
  const pending = continuationId ? buildConversationContext(input.state.snapshot()).pending.find(item => item.id === continuationId) : undefined;
  if (continuationId && !pending) return { ok: false, reason: "contract_rejected", message: "待补事项已结束或无法找到，请核对后继续。" };
  const resolvedResult = resolveClarifyCreateDraft(pending?.draft || (metadata.conversationToolCall ? undefined : input.state.snapshot().pending_clarification?.createDraft), contractResult);
  if (prepared) setPreparedToolMetadata(resolvedResult.action, prepared);
  updateStateFromAction(input.state, resolvedResult);
  return { ok: true, action: resolvedResult.action,...(prepared?.sourceText?{evidenceSourceText:prepared.sourceText}:{}), ...(continuationId ? { continuationId } : {}), ...((metadata.conversationTimeEvidence||prepared?.timeEvidence) ? { timeEvidence: metadata.conversationTimeEvidence||prepared?.timeEvidence } : {}) };
}

function resolveClarifyCreateDraft(
  pendingDraft: Partial<EventDraft> | undefined,
  result: Extract<ContractResult, { ok: true }>,
): Extract<ContractResult, { ok: true }> {
  const action = result.action;
  // 字段补全不能消除时段、目标或确认等业务不确定性；只有已知创建字段才兼容自动补齐。
  if (action.type !== "clarify" || action.responseMode === "hold" || action.responseMode === "review" || action.resolution || action.missing.some(field=>!["title","date","startTime","endTime"].includes(field))) return result;
  if (!pendingDraft && !action.createDraft) return result;

  const shouldMergePendingDraft = canMergeCreateDraft(pendingDraft, action.createDraft);
  let mergedDraft;
  try { mergedDraft=resolveClarifyDraft(shouldMergePendingDraft?pendingDraft||{}:{},action.createDraft||{}); } catch { return result; }
  const mergedResult = normalizeDecision({ action: "create_event", event: mergedDraft });
  if (!mergedResult.ok) return result;
  if (mergedResult.action.type === "create_event") return mergedResult;
  if (mergedResult.action.type === "clarify") {
    return {
      ok: true,
      action: {
        ...mergedResult.action,
        createDraft: mergedDraft,
        ...(action.responseMode ? { responseMode: action.responseMode } : {}),
      },
    };
  }

  return mergedResult;
}

function canMergeCreateDraft(pendingDraft: Partial<EventDraft> | undefined, nextDraft: Partial<EventDraft> | undefined): boolean {
  if (!pendingDraft || !nextDraft) return true;
  if (!pendingDraft.title || !nextDraft.title) return true;
  return pendingDraft.title.trim() === nextDraft.title.trim();
}

function updateStateFromAction(state: ShortTermStateStore, result: Extract<ContractResult, { ok: true }>) {
  const action = result.action;
  if (["manage_memory","confirm_memory","compose_turn","conversation_reply","review_agenda"].includes(action.type))return;
  if (action.type === "plan_range" || action.type === "confirm_plan" || action.type === "status_overview" || action.type === "analyze_schedule" || action.type === "list_events" || action.type === "daily_briefing" || action.type === "settings_summary" || action.type === "manage_todos" && ["list", "list_shelved"].includes(action.operation)) return;
  if (action.type === "clarify" && action.resolution)return;
  if (action.type === "clarify") {
    state.update({
      pending_clarification: {
        question: action.question,
        ...(action.responseMode?{responseMode:action.responseMode}:{}),
        missing: action.missing,
        ...(action.createDraft ? { createDraft: action.createDraft } : {}),
      },
    });
    return;
  }

  state.clearPendingClarification();
}
