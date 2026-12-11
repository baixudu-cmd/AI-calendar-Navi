// 通过合成晚报回执验证待办编号、轻问和回复锚点，发送和日历都使用替身。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveEveningTodoReview } from '../next/core/evening-todo-review.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createBriefingWorker } from '../next/delivery/briefings.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const scope = { tenantId: 'synthetic', userId: 'briefing-review' };
const timezone = 'Asia/Shanghai';
const sessionId = 'session_' + createHash('sha256').update(JSON.stringify('other')).digest('hex');
const initial = [
  { seedId: 'seed_oldest', title: '整理舞台图', targetDate: '2026-12-02', pullbackCount: 2, lastPullbackAt: '2026-12-10', createdAt: '2026-12-01T03:00:00Z' },
  { seedId: 'seed_second', title: '给租赁方回电话', createdAt: '2026-12-06T10:00:00Z' },
  { seedId: 'seed_recent', title: '给场馆发新版本', createdAt: '2026-12-01T03:00:00Z', updatedAt: '2026-12-10T03:00:00Z' },
  { seedId: 'seed_future', title: '下个月交件', createdAt: '2026-11-01T03:00:00Z', targetDate: '2027-01-01' },
  { seedId: 'seed_shelved', title: '已先收起的事', createdAt: '2026-11-01T03:00:00Z', status: 'shelved' },
];

// 记录本地假发送。默认计划每天 20:30 走晚报任务。
async function fixture({ sendResult = 'sent', beforeReceipt } = {}) {
  const repository = createMemoryRepository();
  let now = Date.parse('2026-12-11T20:30:00+08:00');
  const sent = [];
  await repository.transaction(scope, async tx => {
    await tx.put('core_user', 'todos', initial);
    await tx.put('core_user', 'reminder_owner', {
      mode: 'candidate', epoch: 'fixture-only',
      route: { bindingId: 'fixture-binding', receivingAccountId: 'fixture-receiver', platformUserId: 'fixture-sender' },
      briefing: { enabled: true, modes: ['evening'], conversationId: 'other', timezone },
    });
  });
  const worker = createBriefingWorker({
    repository, modules, workerId: 'fake-notify-worker', clock: () => now,
    identity: { async assertStoredScope() { return true; } },
    calendars: {
      async getDefaultTarget() { return { timezone }; },
      async bindAdapter() { return { async listEvents() { return { ok: true, data: [], complete: true }; } }; },
    },
    async send({ payload }) {
      if (!sent.length) assert.equal(await repository.read(scope, 'core_todo_view', sessionId), undefined);
      sent.push(payload);
      await beforeReceipt?.(repository, now);
      return { status: sendResult };
    },
  });
  return { repository, worker, sent, today: () => new Date(now).toISOString(), nextDay: () => { now += 86_400_000; } };
}

test('晚报只问一件五天没动的事，收到回执后才保存编号和回复锚点', async () => {
  const f = await fixture();
  assert.equal((await f.worker.tick(scope)).sent, 1);
  const reply = f.sent[0].message;
  assert.match(reply, /1\. 整理舞台图/u);
  assert.match(reply, /「整理舞台图」有几天没动了。还要留着，还是先划掉？$/u);
  assert.equal((reply.match(/有几天没动了/gu) || []).length, 1);
  assert.doesNotMatch(reply, /已先收起的事/u);
  const todoView = (await f.repository.read(scope, 'core_todo_view', sessionId)).data;
  assert.deepEqual(todoView.ids, ['seed_oldest', 'seed_future', 'seed_second', 'seed_recent']);
  const reviewed = (await f.repository.read(scope, 'core_user', 'todos')).data.find(item => item.seedId === 'seed_oldest');
  assert.equal(reviewed.lastEveningReviewAt, f.today());
  assert.equal(reviewed.pullbackCount, 3);
  assert.equal(reviewed.status, undefined);
  assert.deepEqual(await resolveEveningTodoReview(f.repository, scope, sessionId, {}, f.today()), {
    seedId: 'seed_oldest', title: '整理舞台图', targetDate: '2026-12-02', recordedAt: f.today(),
  });
  assert.equal(await resolveEveningTodoReview(f.repository, scope, sessionId, { pending_delete: {} }, f.today()), undefined);
  assert.equal(await resolveEveningTodoReview(f.repository, { ...scope, userId: 'unrelated' }, sessionId, {}, f.today()), undefined);
  f.nextDay();
  assert.equal((await f.worker.tick(scope)).sent, 1);
  assert.match(f.sent[1].message, /「给租赁方回电话」有几天没动了。/u);
  assert.doesNotMatch(f.sent[1].message, /「整理舞台图」有几天没动了。/u);
});

test('发送结果未知时保留待办状态，不建立编号或回复锚点', async () => {
  const f = await fixture({ sendResult: 'uncertain' });
  assert.equal((await f.worker.tick(scope)).uncertain, 1);
  assert.deepEqual((await f.repository.read(scope, 'core_user', 'todos')).data, initial);
  assert.equal(await f.repository.read(scope, 'core_todo_view', sessionId), undefined);
  assert.equal(await resolveEveningTodoReview(f.repository, scope, sessionId, {}, f.today()), undefined);
});

test('用户在晚报发送中更新待办时，不把旧问句变成当前操作目标', async () => {
  const beforeReceipt = async (repository, now) => repository.transaction(scope, async tx => {
    const todos = await tx.get('core_user', 'todos');
    const updated = todos.data.map(item => item.seedId === 'seed_oldest' ? { ...item, updatedAt: new Date(now).toISOString() } : item);
    await tx.put('core_user', 'todos', updated, { expectedRevision: todos.revision });
  });
  const f = await fixture({ beforeReceipt });
  assert.equal((await f.worker.tick(scope)).sent, 1);
  assert.equal(await resolveEveningTodoReview(f.repository, scope, sessionId, {}, f.today()), undefined);
  const firstTodo = (await f.repository.read(scope, 'core_user', 'todos')).data[0];
  assert.equal(firstTodo.updatedAt, f.today());
  assert.equal(firstTodo.pullbackCount, 2);
  assert.equal(firstTodo.lastEveningReviewAt, undefined);
});
