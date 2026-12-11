// 提醒任务与投递回执分开保存；只有完成接管的个人才会领取，未知发送不会自动重发。
import { createHash } from 'node:crypto';
import { createDeliveryService } from './index.mjs';
import { rememberSentReminder, verifyReminderEvent } from '../core/reminder-follow-up.mjs';
import { checkTodoReminderSource, todoReminderDeliveryId } from '../core/todo-reminders.mjs';
import { meetingReminderExtra } from './meeting-reminder-extra.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 任务状态不改变发送内容身份，修改时间、提前量或对象才会生成另一份投递。
function facts(job) { return { jobId: job.jobId, eventId: job.eventId, title: job.title, start: job.start, leadMinutes: job.leadMinutes, dueAt: job.dueAt }; }
// 已过期实例和未知发送结果均不再次领取。
function due(job, now) { return ['pending', 'failed'].includes(job.status) && !job.deliveryUncertain && !job.occurrenceExpired && Date.parse(job.dueAt) <= now; }

// 真实发送由宿主注入，本模块不会自行读取微信账号或启动旧提醒循环。
export function createReminderWorker({ repository, modules, identity, calendarDirectory, send, clock = Date.now, workerId, maxPerTick = 50, isActive = async () => true, checkSource = async () => ({ allow: true }) }) {
  if (!workerId || typeof send !== 'function' || !Number.isInteger(maxPerTick) || maxPerTick < 1 || maxPerTick > 200) throw Error('提醒执行配置无效');
  // 在发送前核对个人权限、接管代际、微信绑定和任务当前内容。
  const delivery = createDeliveryService({ repository, clock, onSettled: reconcile, authorizeTransaction: async (tx, row) => {
    if (!row.payload.todo) return true;
    const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
    const document = await tx.get('core_user', 'reminders');
    const job = document?.data.jobs.find(item => item.jobId === row.payload.jobId);
    if (!job?.todo || !due(job, clock()) || digest(facts(job)) !== row.payload.jobDigest ||
        row.target.bindingId !== owner?.route?.bindingId || row.target.epoch !== owner?.epoch) return false;
    return checkTodoReminderSource((...args) => tx.get(...args), job, owner);
  }, authorize: async ({ scope, delivery: row }) => {
    if (!await isActive(scope)) return { deferred: true };
    const owner = (await repository.read(scope, 'core_user', 'reminder_owner'))?.data;
    if (owner?.mode !== 'candidate' || owner.epoch !== row.target.epoch || owner.route?.bindingId !== row.target.bindingId) return false;
    await identity.assertStoredScope(scope, { authorization: { kind: 'wechat', id: owner.route.bindingId } });
    const document = await repository.read(scope, 'core_user', 'reminders');
    const job = document?.data.jobs.find(item => item.jobId === row.payload.jobId);
    if (!job || !due(job, clock()) || digest(facts(job)) !== row.payload.jobDigest) return false;
    if (job.todo) return checkTodoReminderSource((...args) => repository.read(scope, ...args), job, owner);
    if (job.snooze) {
      if (job.snooze.bindingId !== owner.route.bindingId || job.snooze.epoch !== owner.epoch) return false;
      return await verifyReminderEvent(calendarDirectory, scope, { ...job, calendarId: job.snooze.calendarId }) ? true : { deferred: true };
    }
    if ((await checkSource(scope, job)).allow !== true) return { deferred: true };
    return true;
  } });

  // 回写只更新同一份任务，用户同时改期或取消时保留新的安排。
  async function reconcile(tx, row) {
    if (!['sent', 'uncertain', 'failed'].includes(row.data.status)) return;
    const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
    if (owner?.mode !== 'candidate' || owner.epoch !== row.data.target.epoch || owner.route?.bindingId !== row.data.target.bindingId) return;
    const record = await tx.get('core_user', 'reminders');
    if (!record) return;
    const document = structuredClone(record.data), job = document.jobs.find(item => item.jobId === row.data.payload.jobId);
    if (!job || digest(facts(job)) !== row.data.payload.jobDigest || !['pending', 'failed'].includes(job.status)) return;
    if (row.data.status === 'sent') { job.status = 'sent'; delete job.deliveryUncertain; delete job.lastError; delete job.lastAttemptAt; }
    else { job.status = 'failed'; job.lastAttemptAt = new Date(row.data.startedAt || row.data.updatedAt).toISOString(); job.lastError = row.data.status === 'uncertain' ? '发送结果待核对，已暂停自动重发' : '发送方确认本次没有发送'; if (row.data.status === 'uncertain') job.deliveryUncertain = true; }
    if (JSON.stringify(document) === JSON.stringify(record.data)) return;
    await tx.put('core_user', 'reminders', document, { expectedRevision: record.revision });
    if (row.data.status === 'sent') await rememberSentReminder(tx, row, job);
  }

  // 每次只准备有限条任务，重复模板继续使用原算法，暂停的迁移任务不进入此处。
  async function tick(scope) {
    if (!await isActive(scope)) return { active: false, paused: true, sent: 0, uncertain: 0 };
    const owner = (await repository.read(scope, 'core_user', 'reminder_owner'))?.data;
    if (owner?.mode !== 'candidate' || typeof owner.epoch !== 'string' || !owner.route?.bindingId) return { active: false, sent: 0, uncertain: 0 };
    await identity.assertStoredScope(scope, { authorization: { kind: 'wechat', id: owner.route.bindingId } });
    const jobs = await repository.transaction(scope, async tx => {
      const record = await tx.get('core_user', 'reminders');
      if (!record) return [];
      const store = modules.reminders.createMemoryWechatReminderStore(record.data.jobs, record.data.series, record.data.eventSettings);
      if ((await store.list()).length !== record.data.jobs.length || (await store.listRecurringSeries()).length !== record.data.series.length) throw Error('提醒资料包含未识别内容，请先核对，未覆盖原任务');
      await store.materializeRecurringSeries(new Date(clock()).toISOString());
      const document = { ...record.data, jobs: await store.list(), series: await store.listRecurringSeries() };
      if (JSON.stringify(document) !== JSON.stringify(record.data)) await tx.put('core_user', 'reminders', document, { expectedRevision: record.revision });
      const ready = [];
      let todos;
      for (const job of document.jobs) {
        if (!due(job, clock())) continue;
        if (job.todo && await checkTodoReminderSource((...args) => todos ??= tx.get(...args), job, owner) !== true) continue;
        ready.push(job);
        if (ready.length >= maxPerTick) break;
      }
      return ready;
    });
    let sent = 0, uncertain = 0, deferred = 0;
    for (const job of jobs) {
      if (!job.todo && !job.snooze && (await checkSource(scope, job)).allow !== true) { deferred++; continue; }
      const jobDigest = digest(facts(job)), id = job.todo ? todoReminderDeliveryId(job) : 'reminder_' + digest([owner.epoch, owner.route.bindingId, jobDigest]);
      // 已有投递沿用原编号及回执。发送阶段重新计算正文，允许只升级文案。
      let row = await repository.read(scope, 'deliveries', id) ?? await delivery.enqueue(scope, { id, channel: 'wechat', target: { ...owner.route, epoch: owner.epoch }, payload: { jobId: job.jobId, jobDigest, ...(job.todo && { todo: true }), message: modules.reminders.formatWechatReminderMessage(job, job.dueAt) }, dueAt: job.dueAt });
      if (row.data.status === 'failed' && clock() - row.data.startedAt >= 60000) await delivery.retryNotSent(scope, id, { retryAt: clock(), maxAttempts: 3 });
      const claim = await delivery.claim(scope, { id, workerId });
      if (claim) row = await delivery.dispatch(scope, claim, async request => {
        // 补充信息读不到时继续发原提醒，密码和链接不写入投递日志。
        const extra = await meetingReminderExtra(repository, scope, job).catch(() => undefined);
        const message = [modules.reminders.formatWechatReminderMessage(job, new Date(clock()).toISOString()), extra].filter(Boolean).join('\n');
        return send({ ...request, payload: { ...request.payload, message } });
      });
      else row = await repository.transaction(scope, async tx => {
        // 重启后也能补记回执；在同一事务内读取当前投递，防止旧结果盖住迟到的成功回执。
        const current = await tx.get('deliveries', id);
        await reconcile(tx, current);
        return current;
      });
      if (claim && row.data.status === 'sent') sent++;
      if (row.data.status === 'uncertain') uncertain++;
    }
    return { active: true, sent, uncertain, deferred };
  }
  return { tick };
}
