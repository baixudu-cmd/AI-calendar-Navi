// 短期 pending 状态生命周期：按下一步动作统一终结过期上下文。

import type { CalendarAction } from "../contract/index.js";
import type { ShortTermStateStore } from "./index.js";
import { isScheduleChoiceQuestion } from "./choice-clarification.js";

export type PendingLifecycleActionType = CalendarAction["type"] | "media_request";
export type PendingLifecycleNextAction = CalendarAction | PendingLifecycleActionType;

// 清理与本次动作无关的 pending 状态，避免后续短回复误触旧上下文。
export function expirePendingInteractionState(state: ShortTermStateStore, nextAction: PendingLifecycleNextAction) {
  const snapshot = state.snapshot();
  const nextActionType = typeof nextAction === "string" ? nextAction : nextAction.type;
  // 组合外壳尚未执行业务；每个真实子步骤会再次进入本函数，分别处理自己的清理。
  if (["compose_turn","manage_memory","confirm_memory"].includes(nextActionType)) return;
  const isReadOnly = ["scope_decline","status_overview","list_events", "review_agenda", "conversation_reply", "analyze_schedule", "daily_briefing", "settings_summary", "draft_availability_message"].includes(nextActionType) || typeof nextAction !== "string" && nextAction.type === "manage_todos" && ["list", "list_shelved"].includes(nextAction.operation);
  if (isReadOnly) return;
  const hasMixedConflictAndSchedule = Boolean(snapshot.pending_conflict && snapshot.pending_schedule);
  const isScheduleContinuation = isScheduleContinuationAction(nextAction);
  // 仍在询问确认对象或编号时，保留原来的保存动作。
  const control = typeof nextAction !== "string" && nextAction.type === "clarify" &&
    (!nextAction.createDraft || !Object.keys(nextAction.createDraft).length) && !nextAction.resolution
    ? nextAction.missing : [];
  const deleteQuestion = control.length > 0 && control.every(field => ["target", "itemNumber", "confirmed"].includes(field));
  const conflictQuestion = control.length > 0 && control.every(field => field === "confirmed");

  const image = snapshot.pending_image_draft;
  if (image && !(nextActionType === "clarify" && 'items' in image)) state.clearPendingImageDraft();
  if (snapshot.pending_delete && nextActionType !== "confirm_delete" && !deleteQuestion) state.clearPendingDelete();
  if (snapshot.pending_conflict && nextActionType !== "confirm_create" && !conflictQuestion && !(hasMixedConflictAndSchedule && isScheduleContinuation)) {
    state.clearPendingConflict();
  }
  if (snapshot.pending_schedule && !isReadOnly && !isScheduleContinuation && !(hasMixedConflictAndSchedule && nextActionType === "confirm_create")) {
    state.clearPendingSchedule();
  }
}

// 仅允许继续现有推荐操作或追问选择哪项推荐。
function isScheduleContinuationAction(nextAction: PendingLifecycleNextAction): boolean {
  if (typeof nextAction === "string") return nextAction === "confirm_schedule" || nextAction === "propose_schedule";
  return nextAction.type === "confirm_schedule" ||
    (nextAction.type === "propose_schedule" && nextAction.contextRef === "pending_schedule") ||
    (nextAction.type === "clarify" && !nextAction.resolution && isScheduleChoiceQuestion(nextAction));
}
