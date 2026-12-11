// 删除流程：解析待确认项目，确认后执行删除，再同步提醒与会话状态。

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

// 明确单次删除也先建立候选并回读；只对唯一普通日程提供直接执行资格。
export async function resolvePendingDelete(action:Extract<CalendarAction,{type:'request_delete_event'}>,state:ShortTermStateStore,calendar:CalendarAdapter,clock:TargetQueryClock={}):Promise<{ok:true;pendingDelete:PendingDeleteState;canCommit?:true}|{ok:false;message:string}>{
 const result=await resolvePendingDeleteCandidate(action,state,calendar,clock);
 if(!result.ok||action.confirmed!==true||'items' in result.pendingDelete||result.pendingDelete.recurringSeries)return result;
 const pending=result.pendingDelete;
 if(!pending.date||!pending.startTime)return result;
 let listed;try{listed=await calendar.listEvents({date:pending.date});}catch{return {ok:false,message:'暂时无法完整核对要删除的日程，本次没有删除。'};}
 if(!hasCompleteCalendarList(listed)||listed.data.some(event=>!event||typeof event.id!=='string'||!event.id||typeof event.title!=='string'||!event.title||!calendarEventInterval(event))||new Set(listed.data.map(event=>event.id)).size!==listed.data.length)return {ok:false,message:'暂时无法完整核对要删除的日程，本次没有删除。'};
 const matches=listed.data.filter(event=>event.id===pending.eventId);
 if(matches.length!==1)return {ok:false,message:'原日程已变化或无法唯一核对，本次没有删除，请重新查询。'};
 const event=matches[0],current=pendingDeleteItemFromCalendarEvent(event);
 if(current.title!==pending.title||current.date!==pending.date||current.startTime!==pending.startTime)return {ok:true,pendingDelete:{...current,source:pending.source}};
 if(event.recurrence)return {ok:true,pendingDelete:{...pending,recurringSeries:true}};
 return {ok:true,pendingDelete:{...current,source:pending.source,...(pending.itemNumber?{itemNumber:pending.itemNumber}:{})},canCommit:true};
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
): Promise<{ ok: boolean; reply: string; calendarChanged?: boolean; postWriteWarning?: string }> {
  const pendingDelete = state.snapshot().pending_delete;
  if (!pendingDelete) return { ok: false, reply: "没有成功：没有待确认的删除。" };

  if (!confirmed) {
    state.clearPendingDelete();
    return { ok: true, reply: "已取消删除。" };
  }

  if (pendingDelete.source === "date_query" || "items" in pendingDelete) {
    if (pendingDelete.source === "event_query" && pendingDelete.requireSelection && itemNumbers.length === 0) {
      return { ok: false, reply: "没有成功：匹配到多个日程，请先回复要删除第几个。" };
    }
    const selection = selectPendingBatchDeleteItems(pendingDelete, itemNumbers);
    if (!selection.ok) return { ok: false, reply: `没有成功：${selection.message}` };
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
