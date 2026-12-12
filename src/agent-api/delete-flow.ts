// 删除流程：解析待确认项目，确认后执行删除，再同步提醒与会话状态。

import { sameUndoEvent } from '../state/calendar-undo.js';
import {calendarEventInterval} from "../calendar/time-interval.js";
import {hasCompleteCalendarList} from "../calendar/read-completeness.js";
import type { CalendarAdapter } from "../calendar/action-executor.js";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import { deleteEvent, deleteManyEvents } from "../calendar-api/index.js";
import type { CalendarAction, EventQuery, EventQueryReference } from "../contract/index.js";
import { formatCalendarDateLabel, formatCalendarEventDetail, formatCalendarEventLine } from "../reply/event-format.js";
import type { PendingDeleteItemState, PendingDeleteState, ShortTermStateStore } from "../state/index.js";
import type { WechatReminderStore } from "../wechat-reminder/index.js";
import { synchronizeCalendarDeletion } from "./post-write.js";
import { findEventsByStructuredQuery, parseEventStart,type TargetQueryClock } from "./event-query.js";

// 微信只允许撤回同会话中刚写入的单场。使用服务器时钟，不接受模型提供的时间。
function canRetractCreation(state: ShortTermStateStore, event: FeishuCalendarEvent, clock: TargetQueryClock) {
  const { last_event: last, last_calendar_write: write, pending_delete } = state.snapshot();
  if (!last?.createdByBotAt || last.reminderContext || last.recurringSeries || pending_delete ||
      write?.kind !== 'create' || write.status !== 'ready' || last.eventId !== event.id) return false;
  const age = (clock.now ? Date.parse(clock.now) : Date.now()) - Date.parse(last.createdByBotAt);
  return age >= 0 && age <= 5 * 60_000 && sameUndoEvent(write.after, event);
}

// 历史引用先从日历完整回读。只有最新单场与写入回执完全一致才豁免预览。
export async function resolvePendingDelete(
  action: Extract<CalendarAction, { type: 'request_delete_event' }>,
  state: ShortTermStateStore,
  calendar: CalendarAdapter,
  clock: TargetQueryClock = {},
  previewOnly = false,
): Promise<{ ok: true; pendingDelete: PendingDeleteState; canCommit?: true } | { ok: false; message: string }> {
  const result = await resolvePendingDeleteCandidate(action, state, calendar, clock);
  if (!result.ok || 'items' in result.pendingDelete) return result;
  const pending = result.pendingDelete;
  if (previewOnly ? pending.source === 'event_query' : action.confirmed !== true || pending.recurringSeries) return result;
  if (!pending.date || !pending.startTime) {
    return previewOnly ? { ok: false, message: '我还核对不到原来是哪一场。你可以发一下日程名和日期。' } : result;
  }
  const current = await readDeleteTargets(calendar, [pending]);
  if (!current)
    return { ok: false, message: '我现在没核对到原来的日程。你可以先查一下这天的安排。' };
  const item = pendingDeleteItemFromCalendarEvent(current[0]);
  const hot = previewOnly && action.target.kind === 'last_event' &&
    (!action.target.eventId || action.target.eventId === pending.eventId) && canRetractCreation(state, current[0], clock);
  const candidate = { ...item, source: pending.source, ...(pending.itemNumber ? { itemNumber: pending.itemNumber } : {}) };
  return {
    ok: true,
    pendingDelete: candidate,
    ...((!previewOnly || hot) && !item.recurringSeries && sameDeleteTarget(pending, item) ? { canCommit: true } : {}),
  };
}

// 按预览涉及的日期回读，先核对完整性，再用供应商编号逐一定位。
async function readDeleteTargets(calendar: CalendarAdapter, items: PendingDeleteItemState[]): Promise<FeishuCalendarEvent[] | undefined> {
  const dates = items.flatMap(item => item.date ? [item.date] : []).sort();
  if (!dates.length || dates.length !== items.length) return;
  const first = dates[0], last = dates[dates.length - 1];
  let listed;
  try {
    listed = await calendar.listEvents(first === last ? { date: first } : { range: { startDate: first, endDate: last } });
  } catch { return; }
  if (!hasCompleteCalendarList(listed) || listed.data.some(event => !event || typeof event.id !== 'string' || !event.id ||
      typeof event.title !== 'string' || !event.title || !calendarEventInterval(event)) ||
      new Set(listed.data.map(event => event.id)).size !== listed.data.length) return;
  const byId = new Map(listed.data.map(event => [event.id, event]));
  const found = items.map(item => byId.get(item.eventId));
  if (found.some(event => !event || event.readonly)) return;
  return found as FeishuCalendarEvent[];
}

// 确认时以预览中的日期、标题、时间、地点和重复范围为准，防止误删已改动的场次。
function sameDeleteTarget(preview: PendingDeleteItemState, current: PendingDeleteItemState) {
  return preview.title === current.title && preview.date === current.date && preview.startTime === current.startTime &&
    (preview.location === undefined || preview.location === current.location) &&
    (preview.endDate === undefined || preview.endDate === current.endDate && preview.endTime === current.endTime) &&
    Boolean(preview.recurringSeries) === Boolean(current.recurringSeries);
}

// 预览之后如果真实场次变了，请用户重新看一遍，避免直接删掉已经改动的会。
async function verifyDeletePreview(calendar: CalendarAdapter, items: PendingDeleteItemState[]) {
  const actual = await readDeleteTargets(calendar, items);
  return actual?.every((item, index) => sameDeleteTarget(items[index], pendingDeleteItemFromCalendarEvent(item)));
}

// 原引用和历史清单仅用于定位候选，不能直接证明当前日历状态。
async function resolvePendingDeleteCandidate(
  action: Extract<CalendarAction, { type: "request_delete_event" }>,
  state: ShortTermStateStore,
  calendar: CalendarAdapter,
  clock:TargetQueryClock={},
): Promise<{ ok: true; pendingDelete: PendingDeleteState } | { ok: false; message: string }> {
  const snapshot = state.snapshot();
  const target = action.target;

  if (target.kind === "last_event") {
    if (!snapshot.last_event) return { ok: false, message: "没有找到刚才那个日程。" };
    return {
      ok: true,
      pendingDelete: {
        eventId: snapshot.last_event.eventId,
        ...(snapshot.last_event.recurringSeries?{recurringSeries:true}:{}),
        title: snapshot.last_event.title,
        source: "last_event",
        date: snapshot.last_event.date,
        startTime: snapshot.last_event.startTime,
      },
    };
  }

  if (target.kind === "event_query") {
    return resolvePendingDeleteByEventQuery(target, state, calendar,clock);
  }

  const source = target.kind === "recent_event_item" ? "recent_event_item" : "briefing_item";
  const item = target.kind === "recent_event_item"
    ? snapshot.recent_event_items?.find((candidate) => candidate.itemNumber === target.itemNumber)
    : snapshot.briefing_items?.find((candidate) => candidate.itemNumber === target.itemNumber);
  if (!item) {
    const label = target.kind === "recent_event_item" ? "刚才展示的日程" : "日报";
    return { ok: false, message: `没有找到${label}里的第 ${target.itemNumber} 条。` };
  }

  return {
    ok: true,
    pendingDelete: {
      eventId: item.eventId,
      title: item.title,
      source,
      itemNumber: item.itemNumber,
      date: item.date,
      startTime: item.startTime,
    },
  };
}

// 查询匹配项目，多结果时要求用户选择具体编号。
async function resolvePendingDeleteByEventQuery(
  target: EventQueryReference,
  state: ShortTermStateStore,
  calendar: CalendarAdapter,
  clock:TargetQueryClock={},
): Promise<{ ok: true; pendingDelete: PendingDeleteState } | { ok: false; message: string }> {
  const matches = await findEventsByStructuredQuery(target, state, calendar,clock);
  if (!matches.ok) return matches;
  if (matches.events.length === 0) {
    // 相近名称只展示供核对，不能建立可被“确认”直接消费的删除目标。
    if(matches.similarCandidates?.length)return {ok:false,message:`没有找到名称一致的日程。以下只是相近候选，尚未选择或删除：\n${formatPendingDeleteItemsForReply(matches.similarCandidates.map(pendingDeleteItemFromCalendarEvent))}\n请用准确名称和日期重新指定要删除的日程；核对后我会再次请求删除确认。`};
    return { ok: false, message: matches.emptyMessage||"没有找到匹配的日程。" };
  }

  const items = matches.events.map(pendingDeleteItemFromCalendarEvent);
  if (items.length === 1) {
    return { ok: true, pendingDelete: { ...items[0], source: "event_query" } };
  }

  return {
    ok: true,
    pendingDelete: {
      source: "event_query",
      title: `匹配到的 ${items.length} 个日程`,
      eventIds: items.map((item) => item.eventId),
      items,
      requireSelection: true,
      ...(target.date ? { date: target.date } : {}),
      ...(target.range ? { range: target.range } : {}),
    },
  };
}

// 查询指定日期范围并生成批量删除确认清单。
export async function resolvePendingBatchDelete(
  query: EventQuery,
  calendar: CalendarAdapter,
): Promise<{ ok: true; pendingDelete: PendingDeleteState & { source: "date_query" } } | { ok: false; message: string }> {
  const listed = await calendar.listEvents(query);
  if (!hasCompleteCalendarList(listed)) return { ok: false, message: "未能完整读取要删除的日程，本次没有建立删除确认，请稍后再试。" };
  if (listed.data.length === 0) return { ok: false, message: "没有找到要删除的日程。" };

  const items = listed.data.map((event) => pendingDeleteItemFromCalendarEvent(event));
  return {
    ok: true,
    pendingDelete: {
      source: "date_query",
      title: `${formatQueryLabel(query)}的 ${items.length} 个日程`,
      eventIds: items.map((item) => item.eventId),
      items,
      ...query,
    },
  };
}

// 确认后删除选中项目，保留部分成功并同步取消提醒。
export async function executeDeleteConfirmation(
  confirmed: boolean,
  state: ShortTermStateStore,
  calendar: CalendarAdapter,
  wechatReminderStore: WechatReminderStore | undefined,
  itemNumbers: number[] = [],
  verifyPreview = false,
): Promise<{ ok: boolean; reply: string; calendarChanged?: boolean; postWriteWarning?: string }> {
  const pendingDelete = state.snapshot().pending_delete;
  if (!pendingDelete) return { ok: false, reply: "没有成功：没有待确认的删除。" };

  if (!confirmed) {
    state.clearPendingDelete();
    return { ok: true, reply: "已取消删除。" };
  }

  const changedReply = { ok: false, reply: '我没核对到刚才那场。你可以先查一下这天的安排，再告诉我删哪场。' };
  if (pendingDelete.source === "date_query" || "items" in pendingDelete) {
    if (pendingDelete.source === "event_query" && pendingDelete.requireSelection && itemNumbers.length === 0) {
      return { ok: false, reply: "没有成功：匹配到多个日程，请先回复要删除第几个。" };
    }
    const selection = selectPendingBatchDeleteItems(pendingDelete, itemNumbers);
    if (!selection.ok) return { ok: false, reply: `没有成功：${selection.message}` };
    if (verifyPreview && !await verifyDeletePreview(calendar, selection.items)) return changedReply;
    const result = await deleteManyEvents(calendar, { eventIds: selection.eventIds, confirmed: true });
    if (!result.ok) {
      if ("partialDeletedEventIds" in result && result.partialDeletedEventIds.length > 0) {
        const deleted = new Set(result.partialDeletedEventIds);
        const deletedItems = selection.items.filter((item) => deleted.has(item.eventId));
        clearDeletedState(state, result.partialDeletedEventIds);
        const warning = await synchronizeCalendarDeletion(wechatReminderStore, result.partialDeletedEventIds);
        return {
          ok: false,
          calendarChanged: true,
          reply: `已删除 ${deletedItems.length} 个日程：\n${formatPendingDeleteItemsForReply(deletedItems)}\n\n其余删除未完成：${result.message}\n请先查询核对剩余日程，再重新选择要删除的项目。${warning}`,
        };
      }
      return { ok: false, reply: formatDeleteExecutionFailure(result.message, formatPendingDeleteItemsForReply(selection.items)) };
    }

    clearDeletedState(state, result.data.deletedEventIds);
    const warning = await synchronizeCalendarDeletion(wechatReminderStore, result.data.deletedEventIds);
    return { ok: true, calendarChanged: true, reply: `已删除 ${result.data.deletedEventIds.length} 个日程：\n${formatPendingDeleteItemsForReply(selection.items)}${warning}` };
  }

  if (itemNumbers.length > 0 && (itemNumbers.length !== 1 || itemNumbers[0] !== 1)) {
    return { ok: false, reply: `没有成功：没有找到待删除列表里的第 ${itemNumbers[0]} 条。` };
  }

  if (verifyPreview && !await verifyDeletePreview(calendar, [pendingDelete])) return changedReply;
  const result = await deleteEvent(calendar, { eventId: pendingDelete.eventId });
  if (!result.ok) return { ok: false, reply: formatDeleteExecutionFailure(result.message, formatPendingDeleteForReply(pendingDelete)) };

  clearDeletedState(state, [pendingDelete.eventId]);
  const warning = await synchronizeCalendarDeletion(wechatReminderStore, [pendingDelete.eventId]);
  return { ok: true, calendarChanged: true, reply: `已删除日程：\n${formatPendingDeleteForReply(pendingDelete)}${warning}`, ...(warning && { postWriteWarning: warning }) };
}

// 限流时保留确认草稿，其他失败如实回复。
function formatDeleteExecutionFailure(message: string, pendingText: string): string {
  if (isRateLimitedCalendarFailure(message)) {
    return `飞书现在限流，刚才这个删除还保留着：\n${pendingText}\n稍后再回复确认删除，我会继续处理。`;
  }

  return `没有成功：${message}`;
}

// 识别日历适配器返回的限流错误。
function isRateLimitedCalendarFailure(message: string): boolean {
  return message.toLowerCase().includes("rate limited");
}

// 核对待删列表编号，拒绝不存在的选择。
function selectPendingBatchDeleteItems(
  pendingDelete: PendingDeleteState & { eventIds: string[]; items: PendingDeleteItemState[] },
  itemNumbers: number[],
): { ok: true; eventIds: string[]; items: typeof pendingDelete.items } | { ok: false; message: string } {
  if (itemNumbers.length === 0) {
    return { ok: true, eventIds: pendingDelete.eventIds, items: pendingDelete.items };
  }

  const selectedItems: typeof pendingDelete.items = [];
  for (const itemNumber of [...new Set(itemNumbers)]) {
    const item = pendingDelete.items[itemNumber - 1];
    if (!item) return { ok: false, message: `没有找到待删除列表里的第 ${itemNumber} 条。` };
    selectedItems.push(item);
  }

  return { ok: true, eventIds: selectedItems.map((item) => item.eventId), items: selectedItems };
}

// 展示待确认删除的日程事实。
export function formatPendingDeleteForReply(pendingDelete: PendingDeleteState): string {
  if ("items" in pendingDelete) return formatPendingDeleteItemsForReply(pendingDelete.items);
  const start = pendingDelete.date && pendingDelete.startTime ? `${pendingDelete.date} ${pendingDelete.startTime}` : undefined;
  return formatCalendarEventDetail({ id: pendingDelete.eventId, title: pendingDelete.title, start,...(pendingDelete.endDate&&pendingDelete.endTime?{end:pendingDelete.endDate+' '+pendingDelete.endTime}:{}),...(pendingDelete.location!==undefined?{location:pendingDelete.location}:{}) },{details:true})+(pendingDelete.recurringSeries?"\n范围：整个重复系列及后续日程。":"");
}

// 为待删除项目生成可续接的编号列表。
export function formatPendingDeleteItemsForReply(items: PendingDeleteItemState[]): string {
  return items
    .map((item, index) =>
      formatCalendarEventLine({ id: item.eventId, title: item.title, start: item.date && item.startTime ? `${item.date} ${item.startTime}` : undefined,...(item.endDate&&item.endTime?{end:item.endDate+" "+item.endTime}:{}),...(item.location!==undefined?{location:item.location}:{}) }, index + 1,{details:true}),
    )
    .join("\n");
}

// 只从会话引用中移除已确认删除成功的项目。
function clearDeletedState(state: ShortTermStateStore, deletedEventIds: string[]) {
  const snapshot = state.snapshot();
  const deleted = new Set(deletedEventIds);
  state.update({
    pending_delete: undefined,
    ...(snapshot.last_event?.eventId && deleted.has(snapshot.last_event.eventId) ? { last_event: undefined } : {}),
    ...(snapshot.briefing_items
      ? { briefing_items: snapshot.briefing_items.filter((item) => !deleted.has(item.eventId)) }
      : {}),
    ...(snapshot.recent_event_items
      ? { recent_event_items: snapshot.recent_event_items.filter((item) => !deleted.has(item.eventId)) }
      : {}),
  });
}

// 将日历返回事实转换成待删清单项目。
export function pendingDeleteItemFromCalendarEvent(event: FeishuCalendarEvent) {
  const parsed = parseEventStart(event.start),end=event.end?parseEventStart(event.end):undefined;
  return {
    ...(typeof event.location==='string'?{location:event.location}:{}),
    ...(end?.date&&end.startTime?{endDate:end.date,endTime:end.startTime}:{}),
    eventId: event.id,
    ...(event.recurrence?{recurringSeries:true}:{}),
    title: event.title,
    ...(parsed.date ? { date: parsed.date } : {}),
    ...(parsed.startTime ? { startTime: parsed.startTime } : {}),
  };
}

// 给删除确认显示具体日期范围。
function formatQueryLabel(query: EventQuery): string {
  if ("date" in query) return formatCalendarDateLabel(query.date);
  return `${formatCalendarDateLabel(query.range.startDate)}到${formatCalendarDateLabel(query.range.endDate)}`;
}
