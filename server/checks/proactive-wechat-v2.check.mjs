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

test('主动早晚报先说实际节奏，再写日程与待办', async () => {
  const todos = [{ seedId: 'seed_open', title: '检查寄件地址' }];
  const empty = await briefingFixture({ todos });
  assert.equal((await empty.worker.tick(scope)).sent, 1);
  assert.match(empty.sent[0].payload.message, /^早报[^\n]+\n今天没有日程。\n\n[\s\S]*检查寄件地址/u);
  const busyMorning = [
    { id: 'audit', title: '核对样品', start: '2026-12-12 09:00', end: '2026-12-12 10:30' },
    { id: 'site', title: '现场验收', start: '2026-12-12 10:45', end: '2026-12-12 12:00' },
  ];
  const next = await briefingFixture({ start: evening, todos, getEvents: date => date === '2026-12-12' ? busyMorning : [] });
  assert.equal((await next.worker.tick(scope)).sent, 1);
  assert.match(next.sent[0].payload.message, /^晚报[^\n]+\n明天有 2 项安排，最早 09:00 开始，上午排得紧，下午 13:30–18:00 空着。\n1\. 09:00—10:30 核对样品/u);
  assert.match(next.sent[0].payload.message, /检查寄件地址/u);
});

test('目标日历读取不完整时不投递早晚报', async () => {
  const incomplete = await briefingFixture({ getEvents: () => undefined });
  await assert.rejects(incomplete.worker.tick(scope), { code: 'BRIEFING_CALENDAR_INCOMPLETE' });
  assert.equal(incomplete.sent.length, 0);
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

// 走签名微信入口和真实工具校验，只替换模型、日历与存储的外部服务。
function memoryConversation(fixture, choices) {
  const secret = 'synthetic-proactive-memory-fixture', decisions = [];
  let at = Date.parse(evening);
  const clock = () => new Date(at).toISOString();
  const verify = createWechatVerifier({ secrets: async () => secret, clock: () => at });
  const core = createNaviCore({ modules, repository: fixture.repository, calendarDirectory: fixture.calendars, clock,
    async complete(payload) {
      const context = JSON.parse(payload.messages.find(message => message.role === 'user').content);
      if (!payload.tools) return { choices: [{ message: { role: 'assistant', content: JSON.stringify({
        scope: 'scheduling', outcomeStates: (context.operations || []).map(({ operationId, state }) => ({ operationId, state })), paragraphs: [],
      }) } }] };
      decisions.push(context);
      const [name, args] = await choices.shift()(context);
      return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `call-${decisions.length}`,
        type: 'function', function: { name: 'select_' + name.replaceAll('.', '_'), arguments: JSON.stringify(args) },
      }] } }] };
    },
  });
  const application = createApplication({ core, identity: { async resolveWechat({ envelope }) {
    const verified = await verify(envelope);
    return { scope, authorization: { kind: 'wechat', id: verified.platformUserId } };
  } } });
  return { decisions, turn(messageId, text) {
    at += 60_000;
    const envelope = signWechatEnvelope({ receivingAccountId: 'fixture-bot', platformUserId: bindingId,
      conversationId: 'default', messageId, text, timestamp: at }, secret);
    return application.request({ action: 'wechat_message', input: { envelope } });
  } };
}

// 让桩模型原样复制候选引用，确认的业务结果仍由真实的服务端执行。
function confirmHabit(confirmed, directReply) {
  return context => {
    assert.equal(context.proactiveMemoryOffer.window, 'afternoon');
    assert.equal(context.proactiveMemoryOffer.directReply, directReply);
    assert.equal(context.proactiveMemoryOffer.sentAt, new Date(evening).toISOString());
    return ['assistant.confirm_memory', { confirmed, confirmationRef: context.confirmationCandidates.find(row => row.kind === 'memory').ref }];
  };
}

test('晚报提议只承接同一会话的有效送达来源', async () => {
  const f = await briefingFixture({ start: evening });
  const at = Date.parse(night);
  await f.repository.transaction(scope, tx => tx.put('core_user', 'experience', { observations: observations(), entries: [], dreamRuns: [] }));
  const dreaming = createNightlyMemoryDream({ repository: f.repository, modules, calendarDirectory: f.calendars, isActive: async () => true, clock: () => at });
  assert.equal((await dreaming.tick(scope)).status, 'complete');
  assert.equal((await f.worker.tick(scope)).sent, 1);
  assert.match(f.sent[0].payload.message, /要不要优先看下午？$/u);
  const store = createCoreMemoryStore({ modules, repository: f.repository, scope });
  assert.deepEqual((await store.load()).entries, []);
  const input = { text: '记住', conversationId: 'default', authorization: { kind: 'wechat', id: bindingId } };
  const acceptedAt = new Date(Date.parse(evening) + 60_000).toISOString();
  const resolve = (extra = {}) => resolveProactiveMemoryOffer({ repository: f.repository, scope, sessionId, input, state: {}, acceptedAt, ...extra });
  assert.equal((await resolve({ input: { ...input, text: '好' } })).pending.id, 'memory-planning-afternoon');
  assert.equal(await resolve({ input: { ...input, authorization: { kind: 'wechat', id: 'other' } } }), undefined);
  assert.equal(await resolve({ state: { pending_delete: { title: '先别操作这件事' } } }), undefined);
  assert.equal(await resolve({ acceptedAt: '2026-12-13T01:00:00.000Z' }), undefined);
  assert.equal(await resolve({ now: new Date(Date.parse(evening) + 86_400_000).toISOString() }), undefined);
  assert.equal(await resolve({ input: { ...input, conversationId: 'other' } }), undefined);
  assert.equal(await resolve({ input: { ...input, inputMode: 'image_text' } }), undefined);
  const offered = await resolve();
  assert.equal(offered.pending.id, 'memory-planning-afternoon');
});

for (const phrase of ['好的记住', '行，记一下']) {
  test(`口语回复「${phrase}」成功确认晚报习惯，重投只返回原结果`, async () => {
    const f = await briefingFixture({ start: evening });
    await f.repository.transaction(scope, tx => recordNightlyHabitCandidate(tx, observations(), Date.parse(night), timezone));
    assert.equal((await f.worker.tick(scope)).sent, 1);
    const { turn, decisions } = memoryConversation(f, [confirmHabit(true, true)]);
    const result = await turn('confirm', phrase);
    assert.equal(result.actionType, 'confirm_memory', JSON.stringify(result));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await turn('confirm', phrase), result);
    assert.equal(decisions.length, 1);
    const store = createCoreMemoryStore({ modules, repository: f.repository, scope });
    assert.deepEqual((await store.load()).entries.map(entry => entry.memory), [{ kind: 'time_window', scope: 'planning', window: 'afternoon', mode: 'prefer' }]);
    assert.equal((await f.repository.read(scope, 'core_memory_offers', sessionId)).data.confirmed, true);
  });
}

test('拒绝习惯后关闭当前建议，后续一句同意不会重新保存', async () => {
  const f = await briefingFixture({ start: evening });
  await f.repository.transaction(scope, tx => recordNightlyHabitCandidate(tx, observations(), Date.parse(night), timezone));
  await f.worker.tick(scope);
  let staleReference;
  const { turn, decisions } = memoryConversation(f, [context => {
    const decision = confirmHabit(false, true)(context);
    staleReference = decision[1].confirmationRef;
    return decision;
  }, context => {
    assert.equal(context.proactiveMemoryOffer, undefined);
    assert.deepEqual(context.confirmationCandidates, []);
    return ['assistant.confirm_memory', { confirmed: true, confirmationRef: staleReference }];
  }, () => ['calendar.list_events', { date: '2026-12-12' }]]);
  const rejected = await turn('reject', '算了别记');
  assert.equal(rejected.actionType, 'confirm_memory');
  assert.equal(rejected.ok, true);
  assert.equal((await f.repository.read(scope, 'core_memory_offers', sessionId)).data.confirmed, false);
  assert.equal((await turn('later', '行，明天有什么安排？')).actionType, 'list_events');
  assert.equal(decisions.length, 3);
  assert.deepEqual((await createCoreMemoryStore({ modules, repository: f.repository, scope }).load()).entries, []);
});

test('换话题不保存习惯，明确回到晚报建议才继续确认', async () => {
  const f = await briefingFixture({ start: evening });
  await f.repository.transaction(scope, tx => recordNightlyHabitCandidate(tx, observations(), Date.parse(night), timezone));
  await f.worker.tick(scope);
  const { turn } = memoryConversation(f, [
    context => {
      assert.equal(context.proactiveMemoryOffer.directReply, true);
      return ['assistant.review_agenda', { date: '2026-12-12' }];
    },
    confirmHabit(true, false),
  ]);
  const store = createCoreMemoryStore({ modules, repository: f.repository, scope });
  const overview = await turn('other-topic', '明天有哪些日程？');
  assert.equal(overview.actionType, 'review_agenda');
  assert.match(overview.reply, /日历|日程/u);
  assert.doesNotMatch(overview.reply, /习惯|记住|等你确认|优先选择下午/u);
  assert.deepEqual((await store.load()).entries, []);
  assert.equal((await f.repository.read(scope, 'core_state', sessionId)).data.state.pending_memory, undefined);
  assert.equal((await turn('return', '刚才晚报的建议可以，以后优先排下午')).actionType, 'confirm_memory');
  assert.equal((await store.load()).entries.length, 1);
});

test('模型判断期间换绑也不能保存原微信的习惯确认', async () => {
  const f = await briefingFixture({ start: evening });
  await f.repository.transaction(scope, tx => recordNightlyHabitCandidate(tx, observations(), Date.parse(night), timezone));
  await f.worker.tick(scope);
  const { turn } = memoryConversation(f, [async context => {
    const decision = confirmHabit(true, true)(context);
    await f.repository.transaction(scope, async tx => {
      const record = await tx.get('core_user', 'reminder_owner');
      await tx.put('core_user', 'reminder_owner', { ...record.data, epoch: 'another-fixture-epoch' }, { expectedRevision: record.revision });
    });
    return decision;
  }]);
  const result = await turn('changed-binding', '这个习惯可以记');
  assert.equal(result.actionType, 'confirm_memory');
  assert.equal(result.ok, false);
  assert.deepEqual((await createCoreMemoryStore({ modules, repository: f.repository, scope }).load()).entries, []);
  assert.equal((await f.repository.read(scope, 'core_memory_offers', sessionId)).data.closedAt, undefined);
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
  assert.doesNotMatch(f.sent[1].payload.message, /要不要优先看/u);
});

test('会前提醒只带真实日程的入会信息，投递记录不含密码', async () => {
  const repository = createMemoryRepository(), sent = [];
  const id = 'evt_' + 'a'.repeat(64);
  const event = { id, title: '产品需求评审', start: '2026-12-11 14:00', end: '2026-12-11 14:30', location: '腾讯会议 123 456' };
  const snapshot = { ...event, id: 'fixture-calendar-id', timezone,
    notes: '腾讯会议\nhttps://meeting.tencent.com/dm/synthetic-QA\n入会密码：8899\n其他说明仅留在日历。' };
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
  assert.equal(sent[0].payload.message, '15 分钟后，14:00「产品需求评审」，腾讯会议 123 456\nhttps://meeting.tencent.com/dm/synthetic-QA\n（密码 8899）');
  const [delivery] = await repository.list(scope, 'deliveries');
  assert.doesNotMatch(JSON.stringify(delivery.data), /8899|synthetic-QA/u);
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
  await replace({ notes: 'https://zoom.us.unrelated.example/j/123456789\n会议密码：8899' });
  assert.equal(await meetingReminderExtra(repository, scope, job), '（密码 8899）');
  await replace({ start: '2026-12-11 16:00', notes: '会议密码：8888' });
  assert.equal(await meetingReminderExtra(repository, scope, job), undefined);
});
