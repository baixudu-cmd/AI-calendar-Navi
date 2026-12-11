// 用合成日历、待办与微信发送回执检查新版主动消息，不访问任何真实账号。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApplication } from '../next/api/application.mjs';
import { createWechatVerifier, signWechatEnvelope } from '../next/channels/wechat.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { planningHabitCandidate, recordNightlyHabitCandidate, resolveProactiveMemoryOffer } from '../next/core/memory-offers.mjs';
import { createCoreMemoryStore } from '../next/core/stores.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { createBriefingWorker } from '../next/delivery/briefings.mjs';
import { meetingReminderExtra } from '../next/delivery/meeting-reminder-extra.mjs';
import { createReminderWorker } from '../next/delivery/reminders.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';
import { createNightlyMemoryDream } from '../next/runtime/memory-dream.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const scope = { tenantId: 'proactive-synthetic', userId: 'member-a' };
const timezone = 'Asia/Shanghai';
const sessionId = 'session_' + createHash('sha256').update(JSON.stringify('default')).digest('hex');
const bindingId = 'fixture-binding';
const owner = { mode: 'candidate', epoch: 'fixture-epoch', route: { bindingId }, briefing: { enabled: true, timezone } };
const identity = { async assertStoredScope(_scope, { authorization }) { assert.equal(authorization.id, bindingId); } };
const morning = '2026-12-11T08:30:00+08:00', night = '2026-12-11T03:00:00+08:00', evening = '2026-12-11T20:30:00+08:00';

// 反馈来自已经确认并完成的几次排程修改，不包含普通新建日程的历史频率。
function observations(times = ['14:00', '14:30', '15:00', '16:00']) {
  return times.map((time, index) => ({
    id: `observation-${index}`, requestId: `request-${index}`,
    observedAt: new Date(Date.parse(night) - (index + 1) * 86_400_000).toISOString(),
    actionType: 'create_events', ok: true, reply: '已安排',
    scheduleFeedback: { kind: 'schedule_time_changed', preferredStartTimes: [time] },
  }));
}

// 早晚报绑定相同的个人仓库和日历，消息保存在本地数组里。
async function briefingFixture({ start = morning, getEvents = () => [], outcome = 'sent', todos } = {}) {
  const repository = createMemoryRepository(), sent = [], reads = [];
  let at = Date.parse(start);
  const calendars = {
    async getDefaultTarget() { return { timezone }; },
    async bindAdapter() {
      return { target: { timezone }, async listEvents({ date }) {
        reads.push(date);
        const events = getEvents(date);
        return events ? { ok: true, complete: true, data: events } : { ok: true, complete: false, data: [] };
      } };
    },
  };
  const setTime = text => { at = Date.parse(text); };
  await repository.transaction(scope, async tx => {
    await tx.put('core_user', 'reminder_owner', owner);
    if (todos) await tx.put('core_user', 'todos', todos);
  });
  const worker = createBriefingWorker({ repository, modules, calendars, identity, clock: () => at, workerId: 'synthetic-briefing',
    async send(request) { sent.push(request); return { status: outcome }; },
  });
  return { repository, sent, reads, calendars, worker, setTime };
}

test('早报给多次顺延的事找出真实空档，保留上一场线下路程时间', async () => {
  const todos = [{ seedId: 'seed_late', title: '核对场地报价', pullbackCount: 3, durationMinutes: 45 }];
  const event = { id: 'synthetic-reservation', title: '到店看场地', start: '2026-12-11 09:00', end: '2026-12-11 10:00', location: '城西展厅' };
  const fixture = await briefingFixture({ todos, getEvents: date => date === '2026-12-11' ? [event] : [] });
  assert.equal((await fixture.worker.tick(scope)).sent, 1);
  const message = fixture.sent[0].payload.message;
  assert.match(message, /今天 10:15–11:00 可以用来处理「核对场地报价」。/u);
  assert.equal(fixture.reads.every(date => date === '2026-12-11'), true);
  assert.deepEqual((await fixture.repository.read(scope, 'core_user', 'todos')).data, todos);
});

test('早报可以建议次日空档，次日不完整则照常发早报而不猜空闲', async () => {
  const todos = [{ seedId: 'seed_due', title: '改合同附件', deadline: '2026-12-12', durationMinutes: 60 }];
  const busy = [{ id: 'all-day-busy', title: '全天培训', start: '2026-12-11', end: '2026-12-12' }];
  const complete = await briefingFixture({ todos, getEvents: date => date === '2026-12-11' ? busy : [] });
  await complete.worker.tick(scope);
  assert.match(complete.sent[0].payload.message, /明天 09:00–10:00 可以用来处理「改合同附件」。/u);
  const incomplete = await briefingFixture({ todos, getEvents: date => date === '2026-12-11' ? busy : undefined });
  assert.equal((await incomplete.worker.tick(scope)).sent, 1);
  assert.doesNotMatch(incomplete.sent[0].payload.message, /可以用来处理/u);
});

test('夜间整理只把多天一致的真实反馈提成待询问习惯', async () => {
  const at = Date.parse(night);
  const valid = observations();
  assert.deepEqual(planningHabitCandidate(valid, at, timezone), {
    id: 'memory-planning-afternoon', window: 'afternoon', samples: 4, days: 4, calculatedAt: at,
  });
  assert.equal(planningHabitCandidate(observations(['09:00', '14:00', '18:00', '14:30']), at, timezone), undefined);
  assert.equal(planningHabitCandidate(valid.map(row => ({ ...row, requestId: 'duplicate' })), at, timezone), undefined);
  assert.equal(planningHabitCandidate(valid.map(row => ({ ...row, scheduleFeedback: undefined })), at, timezone), undefined);
});

test('送达晚报只提出习惯，微信明确回复后才走长期记忆确认', async () => {
  const f = await briefingFixture({ start: evening });
  const at = Date.parse(night);
  await f.repository.transaction(scope, tx => tx.put('core_user', 'experience', { observations: observations(), entries: [], dreamRuns: [] }));
  const dreaming = createNightlyMemoryDream({ repository: f.repository, modules, calendarDirectory: f.calendars, isActive: async () => true, clock: () => at });
  assert.equal((await dreaming.tick(scope)).status, 'complete');
  assert.equal((await f.worker.tick(scope)).sent, 1);
  assert.match(f.sent[0].payload.message, /要不要优先看下午？想记下这个习惯就回“记住”。/u);
  const store = createCoreMemoryStore({ modules, repository: f.repository, scope });
  assert.deepEqual((await store.load()).entries, []);
  const input = { text: '记住', conversationId: 'default', authorization: { kind: 'wechat', id: bindingId } };
  const acceptedAt = new Date(Date.parse(evening) + 60_000).toISOString();
  const resolve = (extra = {}) => resolveProactiveMemoryOffer({ repository: f.repository, scope, sessionId, input, state: {}, acceptedAt, ...extra });
  assert.equal(await resolve({ input: { ...input, text: '好' } }), undefined);
  assert.equal(await resolve({ input: { ...input, authorization: { kind: 'wechat', id: 'other' } } }), undefined);
  assert.equal(await resolve({ state: { pending_delete: { title: '先别操作这件事' } } }), undefined);
  assert.equal(await resolve({ acceptedAt: '2026-12-13T01:00:00.000Z' }), undefined);
  const offered = await resolve();
  assert.equal(offered.pending.id, 'memory-planning-afternoon');
  const secret = 'synthetic-proactive-memory-fixture';
  const timestamp = Date.parse(acceptedAt), verify = createWechatVerifier({ secrets: async () => secret, clock: () => timestamp });
  const envelope = signWechatEnvelope({ receivingAccountId: 'fixture-bot', platformUserId: bindingId,
    conversationId: 'default', messageId: 'remember-habit', text: '记住', timestamp }, secret);
  const core = createNaviCore({ modules, repository: f.repository, calendarDirectory: f.calendars, clock: () => acceptedAt,
    complete: async () => { throw Error('已经约定的确认口令无需重新判断'); },
  });
  const application = createApplication({ core, identity: { async resolveWechat({ envelope: signed }) {
    const verified = await verify(signed);
    return { scope, authorization: { kind: 'wechat', id: verified.platformUserId } };
  } } });
  const result = await application.request({ action: 'wechat_message', input: { envelope } });
  assert.equal(result.actionType, 'confirm_memory', JSON.stringify(result));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual((await store.load()).entries.map(entry => entry.memory), [{ kind: 'time_window', scope: 'planning', window: 'afternoon', mode: 'prefer' }]);
  assert.equal(await resolve(), undefined);
});

test('微信回执未知时无法确认习惯，一周内换成另一种候选也不会再问', async () => {
  const busy = date => [{ id: 'activity', title: '已有安排', start: `${date} 11:00`, end: `${date} 12:00` }];
  const f = await briefingFixture({ start: evening, outcome: 'uncertain', getEvents: busy });
  await f.repository.transaction(scope, tx => recordNightlyHabitCandidate(tx, observations(), Date.parse(night), timezone));
  assert.equal((await f.worker.tick(scope)).uncertain, 1);
  assert.match(f.sent[0].payload.message, /优先看下午/u);
  const input = { text: '记住', conversationId: 'default', authorization: { kind: 'wechat', id: bindingId } };
  assert.equal(await resolveProactiveMemoryOffer({ repository: f.repository, scope, sessionId, input, state: {}, acceptedAt: new Date(Date.parse(evening)).toISOString() }), undefined);
  f.setTime('2026-12-12T20:30:00+08:00');
  await f.repository.transaction(scope, tx => recordNightlyHabitCandidate(tx, observations(['09:00', '10:00', '11:00', '09:30']), Date.parse(night) + 86_400_000, timezone));
  await f.worker.tick(scope);
  assert.equal(f.sent.length, 2);
  assert.doesNotMatch(f.sent[1].payload.message, /想记下这个习惯/u);
});

test('会前提醒只带真实日程的入会信息，投递记录不含密码', async () => {
  const repository = createMemoryRepository(), sent = [];
  const id = 'evt_' + 'a'.repeat(64);
  const event = { id, title: '产品需求评审', start: '2026-12-11 14:00', end: '2026-12-11 14:30', location: '腾讯会议 123 456' };
  const snapshot = { ...event, id: 'fixture-calendar-id', timezone, notes: '腾讯会议\n入会密码：8899\n其他说明仅留在日历。' };
  const jobs = modules.reminders.buildWechatReminderJobs(event, [15], { timezone, leadSource: 'explicit' });
  await repository.transaction(scope, async tx => {
    await tx.put('core_user', 'reminder_owner', owner);
    await tx.put('core_user', 'reminders', { jobs, series: [] });
    await tx.put('calendar-references', id, { externalId: snapshot.id, calendarId: 'fixture', kind: 'event', snapshot });
  });
  const worker = createReminderWorker({ repository, modules, identity, clock: () => Date.parse('2026-12-11T13:45:00+08:00'),
    workerId: 'synthetic-reminder', send: async request => { sent.push(request); return { status: 'sent' }; },
  });
  assert.equal((await worker.tick(scope)).sent, 1);
  assert.equal(sent[0].payload.message, '15 分钟后，14:00「产品需求评审」，腾讯会议 123 456\n（密码 8899）');
  const [delivery] = await repository.list(scope, 'deliveries');
  assert.doesNotMatch(JSON.stringify(delivery.data), /8899/u);
});

test('会前可带官方入会链接或确实相关的待办，同名改期和非会议网址不混用', async () => {
  const repository = createMemoryRepository();
  const eventId = 'evt_' + 'b'.repeat(64), start = '2026-12-11 15:00';
  const job = { eventId, title: '跟潘屿聊合同条款', start, timezone };
  const event = { id: 'isolated-meeting', title: job.title, start, timezone, notes: 'https://unrelated.example/notes\n服务器密码: invalid' };
  const replace = (patch) => repository.transaction(scope, async tx => {
    const prior = await tx.get('calendar-references', eventId);
    return tx.put('calendar-references', eventId, { externalId: event.id, calendarId: 'isolated', kind: 'event', snapshot: { ...event, ...patch } }, { expectedRevision: prior?.revision ?? 0 });
  });
  await replace({});
  assert.equal(await meetingReminderExtra(repository, scope, job), undefined);
  await repository.transaction(scope, async tx => {
    await tx.put('core_user', 'confirmed_memory', { entries: [{ status: 'active', memory: { kind: 'alias', entityKind: 'person', alias: '潘屿', canonical: '潘皓屿' } }] });
    await tx.put('core_user', 'todos', [{ seedId: 'seed_topic', title: '给潘皓屿发修改稿' }]);
  });
  assert.equal(await meetingReminderExtra(repository, scope, job), '顺便提醒，还有一件「给潘皓屿发修改稿」。');
  assert.equal(await meetingReminderExtra(repository, { ...scope, userId: 'other' }, job), undefined);
  await replace({ notes: '加入会议 https://zoom.us/j/123456789' });
  assert.equal(await meetingReminderExtra(repository, scope, job), 'https://zoom.us/j/123456789');
  await replace({ start: '2026-12-11 16:00', notes: '会议密码：8888' });
  assert.equal(await meetingReminderExtra(repository, scope, job), undefined);
});
