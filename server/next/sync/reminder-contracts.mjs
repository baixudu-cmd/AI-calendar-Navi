// 原提醒核对共用任务资格、投递证明与时间重建合同，供镜像和直接来源核对复用。
import { createHash } from 'node:crypto';
import { instant } from '../../calendar-connectors/time.mjs';
import { localTime } from '../connectors/events.mjs';

// 属性顺序不影响并发比较，数组顺序与全部业务字段仍参与核对。
export function stable(value) { return Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value; }
// 完整旧任务发生变化时，本轮不覆盖，即使变化来自另一个正常会话。
export function same(left, right) { return JSON.stringify(stable(left)) === JSON.stringify(stable(right)); }
// 与提醒发送器使用相同事实顺序，明确失败证明不能借用另一份旧消息。
export function jobDigest(job) { return createHash('sha256').update(JSON.stringify({ jobId: job.jobId, eventId: job.eventId, title: job.title, start: job.start, leadMinutes: job.leadMinutes, dueAt: job.dueAt })).digest('hex'); }
// 事务内读取完整集合，不能因漏读另一条发送记录而误认为尚未发送。
export async function scan(tx, collection) {
  const rows = []; let cursor = 0;
  for (let page = 0; page < 50; page++) { const batch = await tx.list(collection, { afterSequence: cursor, limit: 200 }); rows.push(...batch); if (batch.length < 200) return rows; cursor = batch.at(-1).sequence; }
  throw Object.assign(Error('提醒核对资料未读全'), { code: 'RECONCILE_LIMIT' });
}
// 已领取、已发送与未知发送都不允许自动重建；failed必须有当前消息的明确未发送回执。
export function deliveryProblem(job, deliveries) {
  const related = deliveries.filter(row => row.data.channel === 'wechat' && row.data.payload?.jobId === job.jobId);
  if (related.some(row => ['claimed', 'sending', 'sent', 'uncertain'].includes(row.data.status))) return 'DELIVERY_ALREADY_STARTED';
  if (related.some(row => !['pending', 'failed', 'blocked', 'cancelled'].includes(row.data.status))) return 'DELIVERY_STATE_UNKNOWN';
  if (job.status === 'failed' && !related.some(row => row.data.status === 'failed' && row.data.payload?.jobDigest === jobDigest(job))) return 'FAILURE_NOT_CONFIRMED';
  return null;
}
// 普通提醒必须经过既有规范核对，旧默认提前量迁移和未知字段不能在这里被顺带改写。
export async function jobProblem(job, series, modules) {
  if (!job || typeof job.jobId !== 'string' || typeof job.eventId !== 'string' || typeof job.title !== 'string' || typeof job.start !== 'string' || !Number.isFinite(Date.parse(job.dueAt)) || !Number.isInteger(job.leadMinutes)) return 'INVALID_REMINDER';
  if (!['pending', 'failed'].includes(job.status) || job.deliveryUncertain) return 'REMINDER_NOT_PENDING';
  if (job.snooze) return 'SNOOZE_FOLLOWS_ORIGINAL';
  if (job.recurringSeriesId || job.parentSeriesId || job.occurrenceStart || job.occurrenceExpired || series.some(item => item.eventId === job.eventId || item.event?.id === job.eventId)) return 'RECURRING_REMINDER';
  try {
    const normalized = await modules.reminders.createMemoryWechatReminderStore([job], []).list();
    if (normalized.length !== 1 || jobDigest(normalized[0]) !== jobDigest(job) || normalized[0].status !== job.status || normalized[0].leadSource !== job.leadSource) return 'LEGACY_REMINDER_REQUIRES_REVIEW';
  } catch { return 'INVALID_REMINDER'; }
  return null;
}
// 旧到期时刻必须证明来源时区含义，不能把服务器默认时区当作用户日历时区。
export function oldStart(job, timezone) { const value = instant(job.start, job.timezone || timezone); if (value - job.leadMinutes * 60000 !== Date.parse(job.dueAt)) throw Error('REMINDER_TIMEZONE_UNVERIFIED'); return value; }
// 相同提醒内容会被旧存储去重，自动跟随必须先阻止这种隐式合并。
export function messageKey(job) { return JSON.stringify([job.title.trim(), job.start.trim(), job.leadMinutes]); }


// 原提醒只更新标题与时刻，提前量和事件编号仍使用经证明的原值。
export async function buildReminderReplacement(job, source, timezone, now, modules) {
 const displayTimezone=job.timezone||timezone;
 const start=localTime(new Date(source.value.start).toISOString(),displayTimezone);
 const generated=modules.reminders.buildWechatReminderJobs({id:job.eventId,title:source.value.title,start},[job.leadMinutes],{leadSource:job.leadSource,timezone:displayTimezone});
 if(generated.length!==1||generated[0].leadMinutes!==job.leadMinutes||generated[0].eventId!==job.eventId||Date.parse(generated[0].dueAt)!==source.value.start-job.leadMinutes*60000)return{reason:'BUILDER_TIMEZONE_UNSUPPORTED'};
 if(source.value.start<=now)return{reason:'EVENT_ALREADY_STARTED'};
 if(Date.parse(generated[0].dueAt)<now)return{reason:'REMINDER_TIME_ALREADY_PASSED'};
 const next={...job,...generated[0]};delete next.lastError;delete next.lastAttemptAt;delete next.deliveryUncertain;return{next};
}
