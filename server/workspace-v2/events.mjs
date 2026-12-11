// 日历写入、文件交换和草案签名共用明确的目标日历与持久回执。
import { randomUUID } from 'node:crypto';
import { signPlan, readPlan } from '../day-plan-service.mjs';
import { text } from './state.mjs';
import { eventTimes } from '../calendar-connectors/time.mjs';

// 验证日历事件；全天日期使用排他结束日，普通事件保留时区信息。
export function validateEvent(input, timezone) {
  if (!input || typeof input !== 'object') throw new Error('日程内容无效');
  const event = { title: text(input.title, '日程标题', 300), start: text(input.start, '开始时间', 80), end: text(input.end, '结束时间', 80), allDay: input.allDay === true, timezone: input.timezone || timezone, location: text(input.location, '地点', 2000, true), notes: text(input.notes, '备注', 16000, true) };
  new Intl.DateTimeFormat('zh-CN', { timeZone: event.timezone }).format();
  const pattern = event.allDay ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d{3})?(?:Z|[+-]\d{2}:?\d{2})?$/;
  if (!pattern.test(event.start) || !pattern.test(event.end)) throw new Error('日程日期格式无效');
  for (const value of [event.start, event.end]) {
    const date = value.slice(0, 10), parsed = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error('日程日期不存在');
    const clock = value.match(/[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
    if (clock && (Number(clock[1]) > 23 || Number(clock[2]) > 59 || Number(clock[3] || 0) > 59)) throw new Error('日程时刻无效');
  }
  eventTimes(event);
  const reminders = input.reminderMinutes || [];
  if (!Array.isArray(reminders) || reminders.length > 10 || reminders.some(value => !Number.isInteger(value) || value < 0 || value > 40320)) throw new Error('提醒时间无效');
  event.reminderMinutes = [...new Set(reminders)];
  return event;
}

// 草案在半小时内有效，签名包含操作类型和目标日历。
export function issueDraft(kind, payload, key, now = Date.now()) {
  const draft = { planId: randomUUID(), kind, expiresAt: now + 1800000, ...payload };
  const token = signPlan(draft, key);
  if (token.length > 48 * 1024) throw new Error('草案内容较多，请缩小范围或分批导入');
  return { ok: true, ...payload, draft, token, expiresAt: draft.expiresAt };
}

// 只允许确认相同类型的草案，历史回执可在过期后查询。
export function readDraft(token, kind, key, allowExpired = false) {
  const draft = readPlan(token, key, Date.now(), allowExpired);
  if (draft.kind !== kind) throw new Error('草案类型不匹配');
  return draft;
}

// 日历或文件批量写入逐项执行；遇到未知结果立即停下，防止重试造成重复。
export async function commitEvents({ input, kind, key, receipts, resolveTarget, remoteCalendar = value => value, connectorFor }) {
  if (input.confirmed !== true) throw new Error('请先核对草案并明确确认');
  const draft = readDraft(input.token, kind, key, true);
  const existing = await receipts.get(draft.planId);
  if (existing) return { ...existing, duplicate: true };
  if (draft.expiresAt < Date.now()) throw new Error('草案已过期，请重新预览');
  const calendar = resolveTarget(draft.calendarId);
  const connector = await connectorFor(calendar.accountId);
  const events = draft.events || [draft.event];
  const receipt = { ok: false, planId: draft.planId, calendarId: calendar.id, status: 'processing', results: [], reply: '正在写入，请勿重复确认。' };
  if (!await receipts.claim(draft.planId, receipt)) return { ...await receipts.get(draft.planId), duplicate: true };
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    try {
      const created = await connector.create({ calendar: remoteCalendar(calendar), event, requestId: `${draft.planId}-${index}` });
      if (!created?.id) throw new Error('服务未返回可核对的日程编号');
      receipt.results.push({ ok: true, title: event.title, calendarId: calendar.id, event: { title: event.title, start: event.start, end: event.end, allDay: event.allDay === true, timezone: event.timezone } });
      await receipts.save(draft.planId, receipt);
    } catch (error) {
      receipt.status = 'uncertain';
      receipt.results.push({ ok: false, uncertain: true, title: event.title, error: error.message, reply: '写入结果尚未确认，请刷新日历核对。' });
      break;
    }
  }
  for (const event of events.slice(receipt.results.length)) receipt.results.push({ ok: false, skipped: true, title: event.title });
  const count = receipt.results.filter(item => item.ok).length;
  receipt.ok = count === events.length;
  if (receipt.ok) receipt.status = 'complete';
  receipt.reply = `已确认写入 ${count}/${events.length} 项日程。${receipt.ok ? '' : '请先核对回执，本次不会自动重试。'}`;
  await receipts.save(draft.planId, receipt);
  return receipt;
}
