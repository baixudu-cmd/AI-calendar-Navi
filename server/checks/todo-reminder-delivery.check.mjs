// 检查待办提醒的个人隔离、事务和投递边界。发送端只返回合成回执。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCoreStores } from '../next/core/stores.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createReminderWorker } from '../next/delivery/reminders.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const person = { tenantId: 'isolated', userId: 'first' }, other = { tenantId: 'other-tenant', userId: 'second' };
const firstTime = '2026-12-12 10:00', deferredTime = '2026-12-12 10:30';
const firstDue = '2026-12-12T02:00:00.000Z', deferredDue = '2026-12-12T02:30:00.000Z';

// 每项测试重新建立独立仓库，并且不为待办绑定任何真实日历。
async function fixture({ outcome = 'sent' } = {}) {
  const repository = createMemoryRepository();
  const sent = [];
  let now = Date.parse('2026-12-12T01:00:00.000Z');
  const clock = () => now;
  const setClock = time => { now = Date.parse(time); };
  const owner = (scope, epoch = 'original', remindersEnabled = true) => repository.transaction(scope, async tx => {
    const current = await tx.get('core_user', 'reminder_owner');
    return tx.put('core_user', 'reminder_owner', {
      mode: 'candidate', epoch, route: { bindingId: scope.userId, conversationId: 'default' }, notifications: { remindersEnabled },
    }, { expectedRevision: current?.revision ?? 0 });
  });
  await owner(person);
  await owner(other);
  const stores = (scope = person, overrides = {}) => createCoreStores({ modules, repository, scope, clock,
    timezone: 'Asia/Shanghai', todoRemindersEnabled: true, ...overrides });
  const worker = (repo = repository, maxPerTick = 50) => createReminderWorker({ repository: repo, modules, workerId: 'isolated', clock, maxPerTick,
    identity: { assertStoredScope: async (scope, { authorization }) => assert.equal(authorization.id, scope.userId) },
    checkSource: async () => assert.fail('待办提醒不应读取日历'),
    send: async request => { sent.push(request); return { status: outcome, receipt: { attemptId: request.attemptId } }; },
  });
  return { repository, sent, setClock, owner, stores, worker };
}

test('明确补上提醒时间后只保留一条任务，两个账户独立送达', async () => {
  const { repository, stores, worker, setClock, sent } = await fixture();
  const { seedStore, reminderStore } = stores();
  const entry = await seedStore.add({ title: '发验收资料' });
  const captured = await seedStore.add({ title: '发验收资料', reminderAt: firstTime });
  await seedStore.add({ title: '发验收资料', reminderAt: firstTime });
  assert.equal(captured.seedId, entry.seedId);
  assert.deepEqual(await seedStore.getTodoReminder(entry.seedId), { status: 'scheduled', dueAt: firstDue });
  assert.equal((await reminderStore.list()).length, 1);
  const secondary = await stores(other).seedStore.add({ title: '发验收资料', reminderAt: firstTime });
  assert.notEqual(secondary.seedId, entry.seedId);
  assert.equal(await stores(other).seedStore.getTodoReminder(entry.seedId), undefined);
  setClock(firstDue);
  await Promise.all([worker().tick(person), worker().tick(person), worker().tick(other)]);
  assert.deepEqual(sent.map(row => row.target.bindingId).sort(), ['first', 'second']);
  assert.deepEqual(sent.map(row => row.payload.message), ['提醒你，发验收资料', '提醒你，发验收资料']);
  assert.deepEqual(await seedStore.getTodoReminder(entry.seedId), { status: 'sent', dueAt: firstDue });
  assert.equal((await repository.list(person, 'deliveries')).length, 1);
});

test('改时间、关提醒和完成待办立即清掉旧任务，不影响其他待办', async () => {
  const { stores, worker, setClock, sent } = await fixture();
  const { seedStore, reminderStore } = stores();
  const moved = await seedStore.add({ title: '提交合作名单', reminderAt: firstTime });
  const completed = await seedStore.add({ title: '打印布置图', reminderAt: firstTime });
  const cleared = await seedStore.add({ title: '修订报销单', reminderAt: firstTime });
  await seedStore.update([moved.seedId], { reminderAt: deferredTime });
  await seedStore.update([cleared.seedId], { clearReminder: true });
  await seedStore.complete([completed.seedId]);
  assert.deepEqual((await seedStore.list()).map(item => item.seedId), [moved.seedId, cleared.seedId]);
  assert.deepEqual((await reminderStore.list()).map(job => [job.eventId, job.dueAt]), [[moved.seedId, deferredDue]]);
  setClock(firstDue);
  assert.equal((await worker().tick(person)).sent, 0);
  setClock(deferredDue);
  assert.equal((await worker().tick(person)).sent, 1);
  assert.deepEqual(sent.map(row => row.payload.message), ['提醒你，提交合作名单']);
});

test('旧待办、无钟点或未开通知都不会凭空生成微信提醒', async () => {
  const { stores, owner } = await fixture();
  const { seedStore, reminderStore } = stores();
  const historical = await stores(person, { todoRemindersEnabled: false }).seedStore.add({ title: '老资料', reminderAt: firstTime });
  await seedStore.update([historical.seedId], { title: '老的核对资料' });
  const invalid = await seedStore.add({ title: '日期没有钟点', reminderAt: '2026-12-12' });
  const invalidDate = await seedStore.add({ title: '不合法日期', reminderAt: '2027-02-29 10:00' });
  await owner(person, 'original', false);
  const disabled = await seedStore.add({ title: '本人暂停提醒', reminderAt: firstTime });
  for (const entry of [historical, invalid, invalidDate, disabled]) assert.equal(await seedStore.getTodoReminder(entry.seedId), undefined);
  assert.deepEqual(await reminderStore.list(), []);
});

test('候选在发送权限初查后完成时，不会越过发送边界', async () => {
  const { repository, stores, worker, setClock, sent } = await fixture();
  const { seedStore } = stores();
  const entry = await seedStore.add({ title: '复核账目', reminderAt: firstTime });
  setClock(firstDue);
  let worked = false;
  const intercepting = { ...repository, async read(scope, collection, id) {
    const snapshot = await repository.read(scope, collection, id);
    if (!worked && collection === 'core_user' && id === 'todos') {
      worked = true;
      await seedStore.complete([entry.seedId]);
    }
    return snapshot;
  } };
  assert.equal((await worker(intercepting).tick(person)).sent, 0);
  assert.equal(worked, true);
  assert.equal(sent.length, 0);
  assert.equal((await repository.list(person, 'deliveries'))[0].data.status, 'cancelled');
});

test('旧微信代际的待办提醒无法发送，也不挡住当前待办的领取', async () => {
  const { stores, owner, worker, setClock, sent } = await fixture();
  const { seedStore } = stores();
  await seedStore.add({ title: '一条旧提醒', reminderAt: firstTime });
  await owner(person, 'replacement');
  await seedStore.add({ title: '只提醒这一条', reminderAt: firstTime });
  setClock(firstDue);
  assert.equal((await worker(undefined, 1).tick(person)).sent, 1);
  assert.deepEqual(sent.map(row => row.payload.message), ['提醒你，只提醒这一条']);
});

test('发送结果未知时，改回原提醒时间也不会重复发送', async () => {
  const { stores, worker, setClock, sent } = await fixture({ outcome: 'uncertain' });
  const { seedStore, reminderStore } = stores();
  const entry = await seedStore.add({ title: '找同事订房间', reminderAt: firstTime });
  setClock(firstDue);
  assert.equal((await worker().tick(person)).uncertain, 1);
  setClock('2026-12-12T01:50:00.000Z');
  await seedStore.update([entry.seedId], { reminderAt: deferredTime });
  await seedStore.update([entry.seedId], { reminderAt: firstTime });
  assert.deepEqual(await seedStore.getTodoReminder(entry.seedId), { status: 'uncertain', dueAt: firstDue });
  assert.equal((await reminderStore.list()).length, 1);
  setClock(deferredDue);
  await worker().tick(person);
  assert.equal(sent.length, 1);
});

test('待办保存失败时不会单独留下微信提醒', async () => {
  const { repository, stores } = await fixture();
  const broken = { ...repository, transaction(scope, callback) {
    return repository.transaction(scope, tx => callback({ ...tx, put(collection, id, ...rest) {
      if (collection === 'core_user' && id === 'todos') throw Error('模拟待办保存失败');
      return tx.put(collection, id, ...rest);
    } }));
  } };
  await assert.rejects(stores(person, { repository: broken }).seedStore.add({ title: '查物流', reminderAt: firstTime }), /模拟待办保存失败/);
  assert.deepEqual(await stores().seedStore.list(), []);
  assert.deepEqual(await stores().reminderStore.list(), []);
});
