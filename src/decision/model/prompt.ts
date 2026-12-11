// 为日程决策构建结构化上下文与提示词，供独立决策客户端和微信服务共用。
import { readContextEventCandidates } from '../../state/business-resolution.js';
import { activeTodoForDecision } from '../../state/active-todo.js';
import { activeImagePreview } from '../../state/image-preview.js';
import { buildConversationContext } from '../../state/conversation.js';
import { confirmationContext } from '../../state/confirmation-context.js';
import type { ReplyPresentation } from '../../dialogue/reply-types.js';
import type { DecisionRequest } from '../index.js';
import { decisionCoreInstructions } from './prompt-core.js';
import { decisionExamples } from './prompt-examples.js';
import { decisionScenarioInstructions } from './prompt-scenarios.js';

export type ModelMessage = {
  role: 'system' | 'user';
  content: string;
};

type PendingWriteCheck = {
  status: string;
  items: Array<{ title: string; date: string; startTime: string; endTime?: string; attempted: boolean; confirmed: boolean }>;
};

// 核对摘要不携带写前供应商编号、原始备注或可重放参数，并遵守独立4KB预算。
function projectPendingWriteChecks(state: DecisionRequest['state']) {
  const result = { items: [] as PendingWriteCheck[], partial: false, authorityForWrites: false as const };
  for (const receipt of [...(state.turn_receipts || [])].reverse()) {
    if (receipt.status === 'complete' || !receipt.createRecovery) continue;
    const item: PendingWriteCheck = {
      status: receipt.status,
      items: receipt.createRecovery.items.slice(0, 5).map(({ event, attempted, confirmed }) => ({
        title: event.title, date: event.date, startTime: event.startTime,
        ...(event.endTime ? { endTime: event.endTime } : {}), attempted, confirmed: Boolean(confirmed),
      })),
    };
    if (result.items.length >= 8 || Buffer.byteLength(JSON.stringify({ ...result, items: [...result.items, item] }), 'utf8') > 4096) {
      result.partial = true;
      continue;
    }
    result.items.push(item);
  }
  return result;
}

// 微信读取相同的上下文，不必构建独立入口的提示词，也不做一次无用的 JSON 往返。
export function buildModelDecisionContext(request: DecisionRequest) {
  const { state } = request;
  return {
    pendingWriteChecks: projectPendingWriteChecks(state),
    confirmationCandidates: confirmationContext(state, request.now),
    conversation: buildConversationContext(state),
    eventCandidates: readContextEventCandidates(state, request.now),
    secretaryContext: request.secretaryContext,
    calendarInspection: request.calendarInspection,
    ...(request.inputOrigin ? { inputOrigin: request.inputOrigin } : {}),
    state: {
      ...state,
      active_todo: activeTodoForDecision(state, request.now),
      pending_image_draft: activeImagePreview(state, request.now),
      conversation_context: undefined,
      turn_receipts: state.turn_receipts?.map(({ createRecovery, ...receipt }) => receipt),
    },
    ...buildTimeContext(request),
    text: request.text,
  };
}

// 直调保留独立入口的示例。运行中的决策客户端不发送这组示例。
export function buildModelDecisionMessages(
  request: DecisionRequest,
  presentation: ReplyPresentation = 'standalone',
  { includeExamples = presentation === 'standalone' }: { includeExamples?: boolean } = {},
): ModelMessage[] {
  const context = buildModelDecisionContext(request);
  const system = [...decisionCoreInstructions(), ...decisionScenarioInstructions(context)];
  if (includeExamples) system.push(decisionExamples(context));
  return [
    { role: 'system', content: system.join('\n') },
    { role: 'user', content: JSON.stringify(context) },
  ];
}

// 生成模型解析相对日期需要的时间上下文。
function buildTimeContext(request: DecisionRequest): { currentDate: string; timezone: string; now: string } {
  const timezone = request.timezone || "Asia/Shanghai";
  const now = request.now || new Date().toISOString();
  return {
    currentDate: dateInTimezone(now, timezone),
    timezone,
    now,
  };
}

function dateInTimezone(now: string, timezone: string): string {
  const date = new Date(now);
  if (Number.isNaN(date.getTime())) return now.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(date);
}
