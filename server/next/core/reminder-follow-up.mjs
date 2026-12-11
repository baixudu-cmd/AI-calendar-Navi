// 从真实微信发送回执延续当前会话。来源和业务租约由服务端核对。
import { createHash } from 'node:crypto';
import { instant } from '../../calendar-connectors/time.mjs';
import { localTime } from '../connectors/events.mjs';
import { isEventReference } from '../connectors/references.mjs';
import { MAX_SNOOZE_MINUTES } from '../legacy/agent-api/update-shift-source.js';
import { resolveContextEvent } from '../legacy/state/business-resolution.js';

const MAX_CONTEXT_AGE_MS = 90 * 60000;
const stateId = (bindingId, conversationId) => 'reminder_' + createHash('sha256').update(JSON.stringify([bindingId, conversationId])).digest('hex');
export const REMINDER_SOURCE_UNAVAILABLE = '刚才那条提醒里的日程我没核对上。你可以发日程名称和日期，我先查一下。';
const SNOOZE_UNAVAILABLE = { ok: false, reply: REMINDER_SOURCE_UNAVAILABLE };

// 成功回执与任务状态一起写入；只保留这个微信绑定最近看到的一条提醒。
export async function rememberSentReminder(tx, row, job) {
  const { target, sentAt } = row.data, conversationId = target.conversationId || 'default';
  if (!Number.isSafeInteger(sentAt) || typeof target.bindingId !== 'string') return;
  const id = stateId(target.bindingId, conversationId), prior = await tx.get('core_state', id);
  if (prior?.data.receiptId === row.id || prior?.data.sentAt > sentAt) return;
  const reference = isEventReference(job.eventId) ? await tx.get('calendar-references', job.eventId) : undefined;
  const source = reference?.data;
  // 重复日程的系列编号不能拿来操作这一次。已核实的实例编号仍然有效。
  const exactSource = source && !source.deleted && source.kind !== 'series' && (!job.recurringSeriesId || source.kind === 'instance');
  const next = {
    receiptId: row.id, jobId: job.jobId, eventId: job.eventId, title: job.title, start: job.start,
    conversationId, sentAt, bindingId: target.bindingId, epoch: target.epoch,
    ...(job.timezone && { timezone: job.timezone }), ...(exactSource && { calendarId: source.calendarId }),
  };
  await tx.put('core_state', id, next, { expectedRevision: prior?.revision ?? 0 });
}

// 新的聊天、待确认事项和未明回执优先，提醒无法替换这些会话上下文。
export async function recentSentReminder(repository, scope, input, originalState, acceptedAt) {
  if (input.authorization?.kind !== 'wechat' || typeof input.authorization.id !== 'string') return undefined;
  if (Object.keys(originalState).some(key => key.startsWith('pending_') && !key.endsWith('_seed_items') && originalState[key]) ||
      originalState.conversation_context?.pending?.length ||
      originalState.turn_receipts?.some(receipt => receipt.status !== 'complete')) return undefined;
  const id = stateId(input.authorization.id, input.conversationId);
  const reminder = (await repository.read(scope, 'core_state', id))?.data;
  if (!reminder || reminder.bindingId !== input.authorization.id || reminder.conversationId !== input.conversationId) return undefined;
  const age = Date.parse(acceptedAt) - reminder.sentAt;
  const turns = originalState.conversation_context?.turns ?? [];
  const laterTopic = turns.some(turn => Date.parse(turn.time) > reminder.sentAt &&
    (!['conversation_reply', 'scope_decline', 'snooze_reminder'].includes(turn.actionType) || turn.activeEventIds?.length));
  if (!Number.isFinite(age) || age < 0 || age > MAX_CONTEXT_AGE_MS || laterTopic) return undefined;
  const owner = (await repository.read(scope, 'core_user', 'reminder_owner'))?.data;
  if (owner?.mode !== 'candidate' || owner.epoch !== reminder.epoch || owner.route?.bindingId !== reminder.bindingId) return undefined;
  return reminder.calendarId ? reminder : undefined;
}

// 只在本轮内显示提醒的目标。原聊天和确认状态仍从会话存储读取。
export function stateWithReminder(base, reminder) {
  if (!reminder) return base;
  let useReminder = true;
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/u.exec(reminder.start);
  const event = reminder.calendarId && parts ? {
    eventId: reminder.eventId, title: reminder.title, date: parts[1], startTime: parts[2], reminderContext: true,
  } : undefined;
  return {
    ...base,
    snapshot() { const current = base.snapshot(); return useReminder ? { ...current, last_event: event } : current; },
    update(patch) { if (Object.hasOwn(patch, 'last_event')) useReminder = false; base.update(patch); },
  };
}

// 同一个提醒即使通过候选或序号选中，也要核验原日历。
export function isReminderTarget(target, state, reminder, now) {
  if (!target || !reminder) return false;
  if (target.kind === 'last_event') return state.last_event?.reminderContext === true && state.last_event.eventId === reminder.eventId;
  if (target.kind === 'context_event') return resolveContextEvent(state, target.ref, now)?.eventId === reminder.eventId;
  if (target.kind === 'recent_event_item' || target.kind === 'briefing_item') {
    const items = target.kind === 'recent_event_item' ? state.recent_event_items : state.briefing_items;
    return items?.find(item => item.itemNumber === target.itemNumber)?.eventId === reminder.eventId;
  }
  return false;
}

// 在原日历找同一实例，标题和开始时刻变化时不沿用旧提醒发起操作。
export async function verifyReminderEvent(calendarDirectory, scope, reminder) {
  if (!reminder.calendarId || !isEventReference(reminder.eventId)) return undefined;
  try {
    const bound = await calendarDirectory.bindAdapter(scope, { target: reminder.calendarId, readTargets: [reminder.calendarId] });
    const adapter = bound.adapter || bound, zone = adapter.target?.timezone || reminder.timezone || 'Asia/Shanghai';
    const expected = instant(reminder.start, reminder.timezone || zone);
    const exact = event => event?.id === reminder.eventId && event.title === reminder.title && instant(event.start, zone) === expected;
    const result = await adapter.getEventStatus?.(reminder.eventId);
    if (result?.ok && result.status === 'present') return exact(result.event) ? { event: result.event, zone } : undefined;
    if (result?.ok && result.status === 'absent' && result.definitive === true) return undefined;
    const date = localTime(new Date(expected).toISOString(), zone).slice(0, 10), listed = await adapter.listEvents({ date });
    const matches = listed?.ok && listed.complete === true && listed.data.filter(event => event.id === reminder.eventId);
    return matches?.length === 1 && exact(matches[0]) ? { event: matches[0], zone } : undefined;
  } catch { return undefined; }
}

// 在同一业务租约下追加一次微信提醒。已办过时返回原时刻，不覆盖日历和原提醒。
export async function scheduleSnooze({ repository, scope, reminder, minutes, clock, guardTransaction, verify }) {
  if (!reminder?.calendarId || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_SNOOZE_MINUTES || !await verify()) return SNOOZE_UNAVAILABLE;
  return repository.transaction(scope, async tx => {
    await guardTransaction(tx);
    const id = stateId(reminder.bindingId, reminder.conversationId);
    const latest = (await tx.get('core_state', id))?.data;
    const receipt = (await tx.get('deliveries', reminder.receiptId))?.data;
    const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
    const record = await tx.get('core_user', 'reminders');
    const job = record?.data.jobs.find(item => item.jobId === reminder.jobId);
    if (latest?.receiptId !== reminder.receiptId || receipt?.status !== 'sent' || receipt.payload?.jobId !== reminder.jobId ||
        receipt.target?.bindingId !== reminder.bindingId || owner?.mode !== 'candidate' || owner.epoch !== reminder.epoch ||
        owner.route?.bindingId !== reminder.bindingId || job?.status !== 'sent' || job.eventId !== reminder.eventId ||
        job.title !== reminder.title || job.start !== reminder.start) return SNOOZE_UNAVAILABLE;
    const jobId = 'snooze:' + reminder.receiptId, previous = record.data.jobs.find(item => item.jobId === jobId);
    if (previous?.deliveryUncertain) return { ok: false, reply: '再提醒的消息是否送到，我还没核实。这次先不重复发。' };
    const dueAt = previous?.dueAt ?? new Date(Date.parse(clock()) + minutes * 60000).toISOString();
    if (!previous) {
      const next = {
        jobId, eventId: job.eventId, title: job.title, start: job.start, dueAt, status: 'pending', leadMinutes: 0, leadSource: 'at_start',
        ...(job.timezone && { timezone: job.timezone }), ...(job.location && { location: job.location }),
        snooze: { receiptId: reminder.receiptId, calendarId: reminder.calendarId, bindingId: reminder.bindingId, epoch: reminder.epoch },
      };
      await tx.put('core_user', 'reminders', { ...record.data, jobs: [...record.data.jobs, next] }, { expectedRevision: record.revision });
    }
    const label = localTime(dueAt, job.timezone || 'Asia/Shanghai');
    if (previous?.status === 'sent') return { ok: true, reply: `我已经在${label.slice(11, 16)}再提醒过你了。` };
    const date = localTime(clock(), job.timezone || 'Asia/Shanghai').slice(0, 10);
    const when = `${label.startsWith(date) ? '' : label.slice(5, 10).replace('-', '月') + '日 '}${label.slice(11, 16)}`;
    return { ok: true, reply: previous ? `「${job.title}」已经设了 ${when} 再提醒。` : `好，我 ${when} 再提醒你「${job.title}」。` };
  });
}
