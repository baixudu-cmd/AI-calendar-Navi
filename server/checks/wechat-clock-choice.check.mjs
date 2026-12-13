// 固定用户当地 13:15，从微信模型工具入口到合成日历回执核对续接。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createAgentDecisionClient } from '../next/agent/runner.mjs';
import { createSandbox } from './sandbox.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const date = '2026-12-31';
const tomorrow = '2027-01-01';
const title = '核对账单';
const now = date + 'T05:15:00Z';

// 只模拟模型提案，不使用外部服务。各轮共享同一组内存状态。
function fixture() {
  const state = modules.state.createShortTermStateStore();
  const world = createSandbox({ now }, {
    createMemorySeedLiteStore: modules.seed.createMemorySeedLiteStore,
    createMemoryWechatReminderStore: modules.reminders.createMemoryWechatReminderStore,
  });
  let sequence = 0;
  async function turn(text, name, args) {
    const client = createAgentDecisionClient({
      modules, calendar: world.calendar, modelRequest: { toolProtocol: 'facade' },
      async complete(payload) {
        const user = JSON.parse(payload.messages.find(message => message.role === 'user').content);
        assert.equal(user.localClock, '13:15');
        return { id: 'test', model: 'test', choices: [{ index: 0, finish_reason: 'tool_calls',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] } }] };
      },
    });
    return modules.api.handleCalendarAgentRequest({
      text, messageId: 'isolated-' + (++sequence), state, now, timezone: 'Asia/Shanghai', presentation: 'wechat',
      calendar: world.calendar, decisionClient: { decide: client.decide },
    });
  }
  const create = (text, event) => turn(text, 'select_calendar_create', { events: [event] });
  const ask = (text, createDraft, missing) => turn(text, 'select_assistant_clarify', { missing, responseMode: 'ask', createDraft });
  const pending = () => state.snapshot().conversation_context?.pending;
  return { world, create, ask, pending, state };
}

test('下午九点直记当天，不把同一天已过的上午九点写进去', async () => {
  const a = fixture();
  const created = await a.create('下午9点 核对账单', { title, date, startTime: '21:00', startTimeEvidence: '下午9点' });
  assert.equal(created.actionType, 'create_event');
  assert.equal(a.world.events[0].start, date + ' 21:00');
  const b = fixture();
  const asked = await b.create('上午9点 核对账单', { title, date, startTime: '09:00', startTimeEvidence: '上午9点' });
  assert.equal(asked.actionType, 'clarify');
  assert.equal(b.world.stats.writeAttempts, 0);
  assert.equal(b.pending()[0].draft.date, undefined);
  assert.equal(b.pending()[0].draft.startTime, '09:00');
  assert.deepEqual(b.pending()[0].missing, ['date']);
  await b.create('明天', { continuationId: b.pending()[0].id, date: tomorrow });
  assert.equal(b.world.events[0].start, tomorrow + ' 09:00');
});

for (const [i, answer] of ['下午','晚上','今晚','夜里','明天上午','明天'].entries()) {
  test('补钟点再答' + answer + '，原草案只写一次', async () => {
    const f = fixture();
    await f.ask('今天核对账单', { title, date }, ['startTime']);
    const continuationId = f.pending()[0].id;
    const clock = { continuationId, startTimeEvidence: '9点' };
    const result = i % 2
      ? await f.ask('9点', { ...clock, unqualifiedStartTime: '09:00' }, ['timePeriod'])
      : await f.create('9点', { ...clock, startTime: '09:00' });
    assert.ok(result.reply.includes('今晚 9 点，还是明天上午 9 点'), result.reply);
    assert.equal(f.world.stats.writeAttempts, 0);
    assert.equal(f.pending().length, 1);
    assert.equal(f.pending()[0].id, continuationId);
    assert.equal(f.pending()[0].sourceText, '9点');
    assert.equal(f.pending()[0].draft.unqualifiedStartTime, '09:00');
    const morning = answer.startsWith('明天');
    const startTime = morning ? '09:00' : '21:00';
    const done = await f.create(answer, { continuationId, startTime, startTimeEvidence: answer });
    assert.ok(done.calendarChanged, done.reply);
    assert.equal(f.world.stats.writeCount, 1);
    assert.equal(f.world.events[0].start, (morning ? tomorrow : date) + ' ' + startTime);
    assert.equal(f.world.events[0].title, title);
    assert.deepEqual(f.pending(), []);
    assert.equal(f.state.snapshot().pending_clarification, undefined);
    assert.equal(f.state.snapshot().pending_schedule, undefined);
  });
}

for (const hour of [7, 8, 9, 11]) {
  test('下午的草案附带推荐时仍可补数字 ' + hour, async () => {
    const f = fixture();
    await f.ask('明天下午核对账单', { title, date: tomorrow, preferredWindow: 'afternoon' }, ['startTime']);
    const continuationId = f.pending()[0].id;
    assert.equal(f.state.snapshot().pending_schedule.suggestedForClarification, continuationId);
    const context = { text: '1', state: f.state.snapshot(), now };
    const stored = modules.conversation.buildConversationContext(context.state);
    assert.equal(modules.conversation.bareClockCandidate(context, stored), undefined);
    const startTime = String(hour + 12) + ':00';
    const result = await f.create(String(hour), { continuationId, startTime, startTimeEvidence: String(hour) });
    assert.equal(result.calendarChanged, true, result.reply);
    assert.equal(f.world.events[0].start, tomorrow + ' ' + startTime);
    assert.equal(f.world.stats.writeCount, 1);
    assert.equal(f.state.snapshot().pending_schedule, undefined);
  });
}

test('日期单独提交时只取同一件事的次日上午，保留分钟和时长', async () => {
  const f = fixture();
  await f.ask('9点半核对账单，半小时', {
    title, unqualifiedStartTime: '09:30', startTimeEvidence: '9点半', durationMinutes: 30,
  }, ['timePeriod']);
  const result = await f.create('明天。', { continuationId: f.pending()[0].id, date: tomorrow });
  assert.equal(result.calendarChanged, true, result.reply);
  assert.equal(f.world.events[0].start, tomorrow + ' 09:30');
  assert.equal(f.world.events[0].end, tomorrow + ' 10:00');
});

test('已过粗时段不保存今天，明确给出日期的未来安排保持原样', async () => {
  const f = fixture();
  await f.ask('上午核对账单', { title, date, preferredWindow: 'morning' }, ['startTime']);
  assert.equal(f.world.stats.writeAttempts, 0);
  assert.equal(f.pending()[0].draft.date, undefined);
  assert.ok(f.pending()[0].missing.includes('date'));
  const future = fixture();
  await future.create('明天上午九点核对账单', { title, date: tomorrow, startTime: '09:00', startTimeEvidence: '上午九点' });
  assert.equal(future.world.events[0].start, tomorrow + ' 09:00');
});
