// 待办中的明确提醒时间和微信任务在同一个个人事务中更新。
import { createHash, randomUUID } from 'node:crypto';
import { instant, localTime } from '../../calendar-connectors/time.mjs';
import { normalizeTodoReminderAt } from '../legacy/contract/todo-reminder.js';

// 只有带钟点的时间才能建提醒，日期或本机时区不能代替钟点。
function reminderInstant(value, timezone) {
  const local = normalizeTodoReminderAt(value);
  if (!local || !timezone) return undefined;
  try { return new Date(instant(local, timezone)).toISOString(); }
  catch { return undefined; }
}

// 投递编号绑定创建这次提醒的个人微信路线。
export function todoReminderDeliveryId(job) {
  return 'reminder_' + createHash('sha256').update(JSON.stringify([job.todo.epoch, job.todo.bindingId, job.jobId])).digest('hex');
}

// 消息内容必须对应此刻仍存在、未搁置的同一件待办。
export function matchesTodoReminder(job, item) {
  return Boolean(job?.todo?.seedId && item && job.todo.seedId === item.seedId && job.eventId === item.seedId &&
    item.status !== 'shelved' && item.title === job.title && reminderInstant(item.reminderAt, job.timezone) === job.dueAt);
}

// 保留通知开关和接管代际；换绑后由本人明确设新的提醒。
function matchesOwner(job, owner) {
  return owner?.mode === 'candidate' && typeof owner.epoch === 'string' && Boolean(owner.route?.bindingId) &&
    job.todo.bindingId === owner.route.bindingId && job.todo.epoch === owner.epoch;
}

// 来源校验可以使用仓库读取，也可以在领取投递时使用同一个事务。
export async function checkTodoReminderSource(get, job, owner) {
  if (!matchesOwner(job, owner)) return false;
  const todos = (await get('core_user', 'todos'))?.data;
  if (!Array.isArray(todos) || !matchesTodoReminder(job, todos.find(item => item.seedId === job.todo.seedId))) return false;
  return owner.notifications?.remindersEnabled !== false ? true : { deferred: true };
}

// 识别会改变触发事实的写入，同步普通备注和排序时无需读取提醒队列。
function changedSeeds(before, after, explicitlySet) {
  const previous = new Map(before.map(item => [item.seedId, item])), next = new Map(after.map(item => [item.seedId, item]));
  return [...new Set([...previous.keys(), ...next.keys()])].filter(seedId => {
    const old = previous.get(seedId), item = next.get(seedId);
    return (old?.reminderAt || item?.reminderAt) && (explicitlySet.has(seedId) || old?.reminderAt !== item?.reminderAt ||
      old?.title !== item?.title || old?.status !== item?.status);
  }).map(seedId => ({ seedId, old: previous.get(seedId), item: next.get(seedId) }));
}

// 移除旧待办提醒前查投递记录，保留已发和已经跨过发送边界的任务。
async function retainedTodoJob(tx, job) {
  if (job.status === 'sent' || job.deliveryUncertain) return job;
  const receipt = (await tx.get('deliveries', todoReminderDeliveryId(job)))?.data;
  if (receipt?.status === 'sent') return { ...job, status: 'sent' };
  if (receipt?.status === 'sending' || receipt?.status === 'uncertain') return { ...job, deliveryUncertain: true };
  return undefined;
}

// 完成、取消提醒、改时间和恢复使用同一规则，不回填历史待办。
export async function reconcileTodoReminders({ tx, before, after, explicitlySet, timezone, now, enabled }) {
  const changed = changedSeeds(before, after, explicitlySet);
  if (!changed.length) return;
  const row = await tx.get('core_user', 'reminders');
  const document = row?.data ?? { jobs: [], series: [] };
  if (!Array.isArray(document.jobs) || !Array.isArray(document.series)) throw Error('提醒队列需要核对，待办没有更新。');
  const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
  const available = enabled && owner?.mode === 'candidate' && typeof owner.epoch === 'string' && Boolean(owner.route?.bindingId) &&
    owner.notifications?.remindersEnabled !== false && (await tx.get('product_account', 'self'))?.data.status !== 'paused';
  const at = typeof now === 'number' ? now : Date.parse(now);
  const changes = new Map(changed.map(({ seedId, item }) => [seedId, item]));
  const jobs = [];
  for (const job of document.jobs) {
    if (!job.todo || !changes.has(job.todo.seedId) || matchesOwner(job, owner) && matchesTodoReminder(job, changes.get(job.todo.seedId))) {
      jobs.push(job);
    } else {
      const retained = await retainedTodoJob(tx, job);
      if (retained) jobs.push(retained);
    }
  }
  for (const { seedId, old, item } of changed) {
    const dueAt = reminderInstant(item?.reminderAt, timezone);
    if (!available || !item || item.status === 'shelved' || !dueAt || !Number.isFinite(at) || Date.parse(dueAt) <= at) continue;
    const hadJob = document.jobs.some(job => job.todo?.seedId === seedId && matchesOwner(job, owner));
    if (!explicitlySet.has(seedId) && old?.reminderAt === item.reminderAt && !hadJob) continue;
    // 同一待办同时刻的已发、在途和结果未知记录都禁止再次发送。
    if (jobs.some(job => job.todo?.seedId === seedId && job.dueAt === dueAt)) continue;
    jobs.push({
      jobId: 'todo-reminder:' + randomUUID(), eventId: seedId, title: item.title, start: localTime(dueAt, timezone),
      todo: { seedId, bindingId: owner.route.bindingId, epoch: owner.epoch }, timezone,
      leadMinutes: 0, leadSource: 'at_start', dueAt, status: 'pending',
    });
  }
  if (JSON.stringify(jobs) !== JSON.stringify(document.jobs)) {
    await tx.put('core_user', 'reminders', { ...document, jobs }, { expectedRevision: row?.revision ?? 0 });
  }
}

// 回复从同一快照核对当前事项、本人微信路线与实际登记任务。
export async function getTodoReminder(tx, seedId) {
  const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
  if (owner?.mode !== 'candidate' || owner.notifications?.remindersEnabled === false ||
      (await tx.get('product_account', 'self'))?.data.status === 'paused') return undefined;
  const document = (await tx.get('core_user', 'reminders'))?.data;
  const items = (await tx.get('core_user', 'todos'))?.data;
  const item = items?.find(candidate => candidate.seedId === seedId);
  for (const job of document?.jobs ?? []) {
    if (job.todo?.seedId !== seedId || !matchesOwner(job, owner) || !matchesTodoReminder(job, item)) continue;
    const receipt = (await tx.get('deliveries', todoReminderDeliveryId(job)))?.data;
    if (job.status === 'sent' || receipt?.status === 'sent') return { dueAt: job.dueAt, status: 'sent' };
    if (job.deliveryUncertain || ['sending', 'uncertain'].includes(receipt?.status)) return { dueAt: job.dueAt, status: 'uncertain' };
    if (job.status === 'pending' && !['blocked', 'cancelled'].includes(receipt?.status)) return { dueAt: job.dueAt, status: 'scheduled' };
  }
  return undefined;
}
