// 为日程决策构建结构化上下文与提示词，供独立决策客户端和微信服务共用。
import { copyLocalClock } from '../../contract/copy-date.js';
import { isDeepStrictEqual } from 'node:util';
import { orderMobileTodos } from '../../watchlist-pullback/mobile-list.js';
import type { SeedLiteItem } from '../../seed-lite/index.js';
import type { BriefingItemState } from '../../state/index.js';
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

type NumberedTodo = SeedLiteItem & { itemNumber?: number };
type DecisionContext = ReturnType<typeof buildModelDecisionContext>;

// 首轮和只读工具都以用户上次看见的编号为准，已移除的事项留下空号。
export function numberWechatTodos(items: readonly SeedLiteItem[], request: DecisionRequest): NumberedTodo[] {
  const shown = request.state.todo_list_view;
  const active = orderMobileTodos(items, request);
  const numbers = new Map((shown?.ids ?? active.map(item => item.seedId)).map((id, i) => [id, i + 1]));
  const numbered = active.map(item => {
    const itemNumber = numbers.get(item.seedId);
    return itemNumber ? { ...item, itemNumber } : item;
  });
  if (shown) numbered.sort((a: NumberedTodo, b: NumberedTodo) =>
    (a.itemNumber ?? Infinity) - (b.itemNumber ?? Infinity));
  return [...numbered, ...items.filter(item => item.status === 'shelved')];
}

// 日常请求保留所有标题、排期限制和提醒；原话、长备注和整理记录由 inspect_todos 按需读取。
function todoSummary(item: NumberedTodo) {
  const { sourceText, notes, createdAt, updatedAt, lastPullbackAt, lastEveningReviewAt, ...summary } = item;
  return notes ? { ...summary, hasNotes: true } : summary;
}

// 早晚报和最近日程各有自己的展示序号。候选事实不一致时，不能用新时间代替旧展示。
function eventList(items: BriefingItemState[] | undefined, candidates: Map<string, DecisionContext['eventCandidates'][number]>) {
  return items?.map(item => {
    const candidate = candidates.get(item.eventId);
    if (!candidate || candidate.title !== item.title || candidate.date !== item.date ||
        candidate.startTime !== item.startTime) return item;
    return { itemNumber: item.itemNumber, ref: candidate.ref };
  });
}

// 只有能唯一对应完整待补草案时才省掉副本，原话与时间证据始终留在 conversation.pending。
function clarificationLink({ state, conversation }: DecisionContext) {
  const current = state.pending_clarification;
  if (!current) return;
  const matches = conversation.pending.filter(item =>
    current.question === item.question && current.responseMode === item.responseMode &&
    isDeepStrictEqual(current.missing, item.missing) && isDeepStrictEqual(current.createDraft, item.draft));
  return matches.length === 1 ? { continuationId: matches[0].id } : current;
}

// 只精简微信模型看到的数据。完整状态仍供服务端绑定确认引用、恢复写操作和核对回执。
export function buildWechatDecisionContext(request: DecisionRequest) {
  const context = buildModelDecisionContext(request);
  const { state, now, text, ...shared } = context;
  const candidates = new Map(context.eventCandidates.map(item => [item.eventId, item]));
  const receipts = state.turn_receipts?.filter(item => item.status !== 'complete')
    .map(({ id, status, continuationId, createdAt, completedCount, operationCount }) =>
      ({ id, status, continuationId, createdAt, completedCount, operationCount }));
  // 微信只按全局列表解释序号，不重复传入待办、排期、提醒三份分组明细。
  return {
    ...shared,
    state: {
      active_todo: state.active_todo,
      seed_items: state.seed_items && numberWechatTodos(state.seed_items, request).map(todoSummary),
      shelved_seed_items: state.shelved_seed_items?.map(todoSummary),
      todo_list_view: state.todo_list_view,
      memory_items: state.memory_items,
      pending_memory: state.pending_memory,
      pending_plan: state.pending_plan,
      pending_resolution: state.pending_resolution,
      pending_duration_selection: state.pending_duration_selection,
      pending_delete: state.pending_delete,
      pending_conflict: state.pending_conflict,
      pending_schedule: state.pending_schedule,
      pending_image_draft: state.pending_image_draft,
      pending_clarification: clarificationLink(context),
      last_event: state.last_event,
      briefing_items: eventList(state.briefing_items, candidates),
      recent_event_items: eventList(state.recent_event_items, candidates),
      turn_receipts: receipts?.length ? receipts : undefined,
    },
    now,
    text,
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
function buildTimeContext(request: DecisionRequest): { currentDate: string; timezone: string; localClock?: string; now: string } {
  const timezone = request.timezone || "Asia/Shanghai";
  const now = request.now || new Date().toISOString();
  return {
    currentDate: dateInTimezone(now, timezone),
    localClock: copyLocalClock({ now, timezone })?.time.slice(0, 5),
    timezone,
    now,
  };
}

function dateInTimezone(now: string, timezone: string): string {
  const date = new Date(now);
  if (Number.isNaN(date.getTime())) return now.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(date);
}
