// 撤回单场写入前核对最新日历，用原有的更新、删除和提醒同步流程执行。
import { lastEventStateFromCalendarEvent } from '../state/calendar-event.js';
import type { CalendarAdapter } from '../calendar/action-executor.js';
import { hasCompleteCalendarList } from '../calendar/read-completeness.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import { contextCandidate, type ContextEventCandidate } from '../state/business-resolution.js';
import { eventClock, normalizeCalendarUndo, restoreCalendarPatch, sameUndoEvent, type CalendarUndo } from '../state/calendar-undo.js';
import type { CalendarAction } from '../contract/index.js';
import type { ObservedWrite } from './conversation-calendar.js';
import type { CalendarAgentRequest, CalendarAgentResponse } from './types.js';
import { executeDeleteConfirmation, pendingDeleteItemFromCalendarEvent } from './delete-flow.js';
import { formatCalendarEventDetail } from '../reply/event-format.js';

// 仅使用真实且完整的单场写入快照。部分成功、批量操作和未知写入不能覆用旧快照。
export function rememberCalendarWrite(input: CalendarAgentRequest, result: CalendarAgentResponse, writes: ObservedWrite[], action?: CalendarAction) {
  // 读列表或切换目标后不再拥有快速删除资格。回放不能重置时间。
  const last = input.state.snapshot().last_event;
  if (last?.createdByBotAt && result.actionType !== 'replayed' &&
      (writes.length || result.calendarChanged || action?.type !== 'conversation_reply' || action.kind !== 'acknowledge')) {
    const { createdByBotAt, ...ordinary } = last;
    input.state.update({ last_event: ordinary });
  }
  if (input.presentation !== 'wechat' || result.actionType === 'undo_calendar_write' || (!writes.length && !result.calendarChanged)) return;
  const previous = input.state.snapshot();
  const write = writes.length === 1 ? writes[0] : undefined;
  const next = result.ok && write?.ok && write.kind !== 'delete'
    ? normalizeCalendarUndo({ kind: write.kind, before: write.beforeEvent, after: write.event, status: 'ready' }) : undefined;
  if (previous.last_calendar_write?.status === 'awaiting_delete' && previous.pending_delete
      && !('items' in previous.pending_delete) && previous.pending_delete.eventId === previous.last_calendar_write.after.id)
    input.state.clearPendingDelete();
  // 只能从单场新建成功回执签发，批量、恢复、重复系列与改期不会获得资格。
  const instant = input.now ? Date.parse(input.now) : Date.now();
  const fresh = next?.kind === 'create' && next.after.id === previous.last_event?.eventId &&
    result.actionType === 'create_event' && (action?.type === 'create_event' || action?.type === 'confirm_create') &&
    Number.isFinite(instant) && write?.event;
  input.state.update({
    last_calendar_write: next,
    ...(fresh ? { last_event: lastEventStateFromCalendarEvent(fresh, new Date(instant).toISOString()) } : {}),
  });
}

// 一次完整读取要能在同一天唯一定位同一事件，确认之前没有其他改动。
async function readUndoTarget(calendar: CalendarAdapter, undo: CalendarUndo): Promise<FeishuCalendarEvent | undefined> {
  const date = eventClock(undo.after.start)?.date;
  if (!date) return;
  const listed = await calendar.listEvents({ date }).catch(() => undefined);
  if (!hasCompleteCalendarList(listed) || listed.complete !== true) return;
  const matches = listed.data.filter(event => event.id === undo.after.id);
  if (matches.length === 1 && !matches[0].readonly && !matches[0].readOnly && matches[0].writable !== false
      && sameUndoEvent(undo.after, matches[0])) return matches[0];
}

// 只有要调用日历写接口时才保存正在核对的状态，冲突或前置读取失败可安全重新操作。
function guardedUndoCalendar(input: CalendarAgentRequest, undo: CalendarUndo, operation: 'updateEvent' | 'deleteEvent'): CalendarAdapter {
  const calendar = input.calendar;
  async function beforeMutation(eventId: string) {
    if (eventId !== undo.after.id || !await readUndoTarget(calendar, undo)) return false;
    input.state.update({ last_calendar_write: { ...undo, status: 'checking' } });
    await input.saveInteractionState?.();
    return true;
  }
  const uncertain = { ok: false as const, code: 'invalid_response' as const, message: '这场日程刚有变化，没能核实撤回。' };
  // 重读原日历并持久保存核对状态后，才交给原适配器提交。
  return operation === 'updateEvent' ? { ...calendar, async updateEvent(args) {
    if (!await beforeMutation(args.eventId)) return uncertain;
    const result = await calendar.updateEvent(args);
    if (!result.ok || undo.before && sameUndoEvent(undo.before, result.data)) return result;
    return { ...uncertain, message: '我还没核对到恢复后的内容。你可以先查询这场日程。' };
  } } : { ...calendar, async deleteEvent(args) {
    return await beforeMutation(args.eventId) ? calendar.deleteEvent(args) : uncertain;
  } };
}

type UndoUpdate = (action: Extract<CalendarAction, { type: 'update_event' }>, candidate: ContextEventCandidate, calendar: CalendarAdapter) => Promise<CalendarAgentResponse>;

// 新增日程的撤回继续走删除确认。修改日程仅把已知字段恢复到真实记录中的原值。
export async function undoCalendarWrite(input: CalendarAgentRequest, requestId: string, update: UndoUpdate): Promise<CalendarAgentResponse> {
  const respond = (ok: boolean, reply: string): CalendarAgentResponse => ({ ok, reply, requestId, actionType: 'undo_calendar_write' });
  const state = input.state.snapshot();
  const undo = state.last_calendar_write;
  if (!undo) return respond(false, '我没找到这段对话里能撤回的单场变更。你可以发日程名称和想恢复的时间。');
  if (undo.status === 'checking') return respond(false, '上一次撤回还没核对完。你可以发“查一下' + undo.after.title + '”，先看日历上的结果。');
  if (state.pending_resolution?.status === 'uncertain' || state.turn_receipts?.some(receipt => receipt.status !== 'complete'))
    return respond(false, '前一次提交的结果还在核对。你可以发“查一下' + undo.after.title + '”。');
  const current = await readUndoTarget(input.calendar, undo);
  if (!current) return respond(false, '我没能核对“' + undo.after.title + '”的当前安排。你可以发“查一下' + undo.after.title + '”。');
  if (undo.kind === 'create') {
    if (state.pending_delete && undo.status !== 'awaiting_delete') return respond(false, '还有一条删除在等你确认。你可以先回复“取消删除”，再撤回刚才新加的日程。');
    input.state.update({
      pending_delete: { ...pendingDeleteItemFromCalendarEvent(current), source: 'last_event' },
      last_calendar_write: { ...undo, status: 'awaiting_delete' },
    });
    return respond(true, '要撤回刚加的“' + current.title + '”？回“确认删除”就行。');
  }
  const restored = undo.before;
  const patch = restored && restoreCalendarPatch(restored, undo.after);
  const candidate = contextCandidate(current, 1);
  if (!restored || !patch || !candidate) return respond(false, '我没能核对改动前的内容。你可以发日程名称和想恢复的安排。');
  const action = { type: 'update_event' as const, target: { kind: 'context_event' as const, ref: candidate.ref }, patch };
  const result = await update(action, candidate, guardedUndoCalendar(input, undo, 'updateEvent'));
  if (!result.ok || !result.calendarChanged) return { ...result, actionType: 'undo_calendar_write' };
  input.state.update({ last_calendar_write: undefined });
  const title = '“' + restored.title + '”';
  const slot = patch.startTime ? formatCalendarEventDetail(
    { ...restored, title: '', location: undefined, busy: undefined }, { ...input, natural: true },
  ).trim() : undefined;
  const fields = [
    ...(patch.title !== undefined ? ['标题改回' + title] : []),
    ...(slot ? ['时间改回' + slot] : []),
    ...(patch.location !== undefined ? [restored.location ? '地点改回' + restored.location : '清掉了刚加的地点'] : []),
    ...(patch.notes !== undefined ? ['恢复了原备注'] : []),
    ...(patch.reminderMinutes !== undefined || patch.reminderAtStart !== undefined ? ['恢复了原提醒'] : []),
  ];
  const reply = fields.length === 1 && slot ? '已把' + title + '改回' + slot : fields.join('，');
  return { ...result, actionType: 'undo_calendar_write', reply: reply + '。' + (result.postWriteWarning || '') };
}

// 撤回新增的删除确认仍须逐次核对原对象。过期或变更后清掉旧确认。
export async function confirmUndoDelete(input: CalendarAgentRequest, confirmed: boolean, itemNumbers: number[], requestId: string): Promise<CalendarAgentResponse | undefined> {
  const { last_calendar_write: undo, pending_delete: pending } = input.state.snapshot();
  if (undo?.kind !== 'create' || !pending || 'items' in pending || pending.eventId !== undo.after.id
      || !['awaiting_delete', 'checking'].includes(undo.status)) return;
  const result = (ok: boolean, reply: string): CalendarAgentResponse => ({ ok, reply, requestId, actionType:'undo_calendar_write' });
  if (!confirmed) {
    input.state.clearPendingDelete();
    if (undo.status === 'awaiting_delete') input.state.update({ last_calendar_write: { ...undo, status: 'ready' } });
    return result(true, '好，保留“' + undo.after.title + '”。');
  }
  if (undo.status === 'checking') return result(false, '上一次撤回还没核对完。你可以发“查一下' + undo.after.title + '”。');
  if (!await readUndoTarget(input.calendar, undo)) {
    input.state.clearPendingDelete();
    input.state.update({ last_calendar_write: undefined });
    return result(false, '这场日程现在和刚创建时不一样。你可以先发“查一下' + undo.after.title + '”。');
  }
  const deleted = await executeDeleteConfirmation(true, input.state, guardedUndoCalendar(input, undo, 'deleteEvent'), input.wechatReminderStore, itemNumbers);
  if (deleted.ok && deleted.calendarChanged) {
    input.state.update({ last_calendar_write: undefined });
    return { ...result(true, '已撤回刚加的“' + undo.after.title + '”。' + (deleted.postWriteWarning || '')), calendarChanged: true };
  }
  return { ...deleted, requestId, actionType: 'undo_calendar_write' };
}
