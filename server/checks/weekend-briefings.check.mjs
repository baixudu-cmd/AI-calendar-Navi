// 周末简报只使用合成日历、内存待办和模拟微信投递。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { briefingSettings, createBriefingWorker } from '../next/delivery/briefings.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';
import { createNotificationSettings } from '../next/product/notification-settings.mjs';
import { proactiveSchedule } from '../next/migration/proactive.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const scope = { tenantId: 'synthetic', userId: 'weekend-briefings' };
const route = { bindingId: 'synthetic-binding', receivingAccountId: 'synthetic-receiver', platformUserId: 'synthetic-sender' };
const todo = { seedId: 'seed_sample', title: '整理花园' };
const sunday = { now: '2026-12-13T20:30:00-08:00', timezone: 'America/Los_Angeles' };
const event = (start, id = start) => ({ id, title: '周末读书', start });
const complete = data => ({ ok: true, complete: true, data });

// 单日和整周使用不同读取结果，避免误用周一数据推算全周。
async function fixture({ now = '2026-12-12T08:30:00+14:00', timezone = 'Pacific/Kiritimati',
    todos = [todo], daily = [], weekly = () => complete([]), settings = {}, reminder } = {}) {
  const repository = createMemoryRepository();
  const sent = [], requests = [];
  let at = Date.parse(now);
  await repository.transaction(scope, async tx => {
    await tx.put('core_user', 'todos', todos);
    await tx.put('core_user', 'reminder_owner', { mode: 'candidate', epoch: 'fake', route,
      briefing: { enabled: true, timezone, ...settings } });
    if (reminder) {
      await tx.put('core_user', 'reminders', { series: [], jobs: [{
        jobId: 'test-job', title: todo.title, eventId: todo.seedId, timezone,
        todo: { seedId: todo.seedId, bindingId: route.bindingId, epoch: 'fake' },
        dueAt: '2026-12-11T20:00:00.000Z', status: reminder,
      }] });
    }
  });
  const identity = {
    async assertStoredScope() { return true; },
    async listWechatBindingsForScope() { return { items: [{ ...route, status: 'active' }] }; },
  };
  const calendars = {
    async getDefaultTarget() { return { timezone }; },
    async bindAdapter() { return { async listEvents(query) {
      requests.push(query);
      return query.range ? weekly() : complete(daily);
    } }; },
  };
  const worker = createBriefingWorker({ repository, modules, workerId: 'test-weekend', clock: () => at,
    identity, calendars, async send({ payload }) { sent.push(payload); return { status: 'sent' }; } });
  return { sent, requests, repository, calendars, identity, async tick() {
    const result = await worker.tick(scope);
    at += 61_000;
    return result.sent;
  } };
}

test('旧配置默认周末静默，可明确关闭，旧页面只改时间时保留设置', async () => {
  const config = briefingSettings({ enabled: true }, 'Asia/Shanghai');
  assert.equal(config.quietWeekendMorning, true);
  assert.equal(proactiveSchedule({ ...config, quietWeekendMorning: false }).quietWeekendMorning, false);
  assert.throws(() => briefingSettings({ enabled: true, quietWeekendMorning: 0 }, 'Asia/Shanghai'));
  const f = await fixture();
  const api = createNotificationSettings({ ...f, authorize: () => true });
  const input = { remindersEnabled: true, morningEnabled: true, eveningEnabled: true,
    morningTime: '08:30', eveningTime: '20:30', timezone: 'Pacific/Kiritimati' };
  assert.equal((await api.view(scope)).quietWeekendMorning, true);
  await api.update(scope, { ...input, quietWeekendMorning: false });
  assert.equal((await api.update(scope, input)).quietWeekendMorning, false);
  assert.equal(await f.tick(), 1);
});

test('本人当地周末普通待办、未来待办和已搁置事项不触发早报，也不推进待办', async () => {
  for (const day of ['12', '13']) {
    const todos = [todo, { seedId: 'later', title: '拿衣服', deadline: '2026-12-17' },
      { seedId: 'stopped', title: '暂停', status: 'shelved', deadline: '2026-12-10' }];
    const f = await fixture({ now: '2026-12-' + day + 'T08:30:00+14:00', todos });
    assert.equal(await f.tick(), 0);
    assert.equal(f.sent.length, 0);
    assert.deepEqual((await f.repository.read(scope, 'core_user', 'todos')).data, todos);
    assert.deepEqual(f.requests, [{ date: '2026-12-' + day }]);
  }
  assert.equal(await (await fixture({ now: '2026-12-14T08:30:00+14:00' })).tick(), 1);
});

test('周末有日程、当天要处理或已经过期的待办仍发送一次早报', async () => {
  for (const options of [{ daily: [event('2026-12-12 09:00')], todos: [] },
      ...[{ deadline: '2026-12-11' }, { deadline: '2026-12-12' }, { targetDate: '2026-12-12' }]
        .map(fields => ({ todos: [{ ...todo, ...fields }] }))]) {
    const f = await fixture(options);
    assert.equal(await f.tick(), 1);
    assert.equal(await f.tick(), 0);
    assert.equal(f.sent.length, 1);
    assert.ok(!f.sent[0].message.includes('下周共'));
  }
});

test('只对本人当天仍待送达的待办提醒发早报，已送达不重复打扰', async () => {
  const todos = [{ ...todo, reminderAt: '2026-12-12 10:00' }];
  assert.equal(await (await fixture({ todos, reminder: 'pending' })).tick(), 1);
  assert.equal(await (await fixture({ todos, reminder: 'sent' })).tick(), 0);
});

test('按个人时区在周日晚报附一段周一至周日概览，保留旧待办的回复锚点', async () => {
  const todos = [{ ...todo, createdAt: '2026-12-01T00:00:00Z' }];
  const weekly = () => complete([event('2026-12-14 10:00'), event('2026-12-20 09:00'), event('2026-12-20 12:00')]);
  const f = await fixture({ ...sunday, todos, daily: [event('2026-12-14 10:00')], weekly });
  assert.equal(await f.tick(), 1);
  assert.equal(await f.tick(), 0);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.requests.filter(q => q.range), [{ range: { startDate: '2026-12-14', endDate: '2026-12-20' } }]);
  const { message, eveningReview } = f.sent[0];
  assert.ok(message.includes('下周共 3 场，周日最忙，有 2 场。'));
  assert.ok(message.includes('「整理花园」超过一周没动了'));
  assert.ok(!message.includes('有几天没动了'));
  assert.ok(message.slice(message.indexOf('下周共')).split('\n').length <= 4);
  assert.equal(eveningReview.seedId, todo.seedId);
});

test('周日晚报周一空但周内有日程时仍有概览，最近更新过的待办不算积压', async () => {
  const weekly = () => complete([event('2026-12-15 09:00'), event('2026-12-17 14:00')]);
  const f = await fixture({ ...sunday, weekly, todos: [] });
  assert.equal(await f.tick(), 1);
  assert.ok(f.sent[0].message.includes('下周共 2 场'));
  const recent = await fixture({ ...sunday, weekly,
    todos: [{ ...todo, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-12-13T00:00:00Z' }] });
  assert.equal(await recent.tick(), 1);
  assert.ok(!recent.sent[0].message.includes('一周没动'));
});

test('周历失败或读取不完整时仍发正常晚报，其他夜晚不读周历', async () => {
  for (const weekly of [() => { throw Error('模拟超时'); }, () => ({ ...complete([]), complete: false }),
      () => ({ ...complete([event('2026-12-14 09:00')]), partial: true })]) {
    const f = await fixture({ ...sunday, weekly });
    assert.equal(await f.tick(), 1);
    assert.ok(f.sent[0].message.includes('整理花园'));
    assert.ok(!f.sent[0].message.includes('下周'));
  }
  const f = await fixture({ now: '2026-12-12T20:30:00-08:00', timezone: 'America/Los_Angeles' });
  assert.equal(await f.tick(), 1);
  assert.ok(f.requests.every(q => q.date === '2026-12-13'));
});
