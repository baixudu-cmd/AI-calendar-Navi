// 用同一个 SDK 调度器和内存数据核对并发边界，不访问外部日历或微信。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentDecisionClient } from '../next/agent/runner.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const now = '2027-01-04T08:00:00+08:00';
const date = '2027-01-05';
const event = { date, title: '验收', startTime: '14:00', startTimeEvidence: '14:00' };
const request = { now, timezone: 'Asia/Shanghai', text: '明天14:00验收', state: {} };
const create = ['select_calendar_create', { events: [event] }];
const query = ['select_query_schedule', { scope: 'calendar', date }];

// 记录模型每次实际收到的工具和结果；业务动作绝不由桩函数执行。
function fixture(batches, options = {}) {
  const payloads = [], traces = [];
  let authorized = 0;
  const client = createAgentDecisionClient({
    modules, calendar: {}, modelRequest: { toolProtocol: 'facade' },
    beforeRead: async () => { authorized++; },
    onTrace: row => traces.push(row),
    async complete(payload) {
      const batch = batches[payloads.length];
      payloads.push(payload);
      assert.ok(batch);
      const calls = batch.map(([name, args], index) => ({
        id: 'call_' + payloads.length + '_' + index, type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      }));
      return { id: 'isolated', model: 'isolated', choices: [{ index: 0, finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: calls } }] };
    },
    ...options,
  });
  return { client, traces, payloads, reads: () => authorized };
}

// 读取同一轮返回的工具结果，不根据工具名推断是否执行。
function results(payload) {
  return payload.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
}

test('多天日历、待办和习惯同时读取，全部返回后只选择一次动作', async () => {
  let active = 0, peak = 0;
  // 等待一个事件循环以区分并行和逐项读取，不比较机器速度。
  async function overlap(value) {
    peak = Math.max(peak, ++active);
    await delay(10);
    active--;
    return value;
  }
  const f = fixture([
    [['inspect_calendar', { date }], ['inspect_calendar', { date: '2027-01-07' }], ['inspect_todos', {}], ['inspect_memory', {}]],
    [create],
  ], {
    calendar: { listEvents: q => overlap({ ok: true, data: [{ title: q.date, start: q.date + ' 09:00' }] }) },
    seedStore: { list: () => overlap([{ seedId: 'seed_doc', title: '校稿', notes: '核对编号' }]) },
    memoryStore: { load: () => overlap({ entries: [] }) },
  });
  const selected = await f.client.decide({ ...request, state: { todo_list_view: { ids: ['seed_old','seed_doc'], shownAt: now } } });
  assert.equal(selected.type, 'create_event');
  assert.equal(peak, 4);
  assert.equal(f.reads(), 4);
  assert.equal(f.payloads.length, 2);
  const facts = results(f.payloads[1]);
  assert.equal(facts.length, 4);
  assert.deepEqual(facts.slice(0, 2).map(fact => fact.events[0].title), [date, '2027-01-07']);
  assert.ok(facts.slice(0, 2).every(fact => fact.complete && !fact.authorityForWrites));
  assert.equal(facts[2].items[0].itemNumber, 2);
  assert.equal(facts[2].items[0].notes, '核对编号');
  assert.equal(facts[3].available, true);
});

test('并行请求在调用前占用预算，超额和不完整读取均不能声称空闲', async () => {
  let invoked = 0;
  const lookup = ['inspect_calendar', { date }];
  const f = fixture([[lookup, lookup, lookup], [query]], {
    limits: { maxReads: 1 }, calendar: { async listEvents() { invoked++; return { ok: true, data: [], partial: true }; } },
  });
  assert.equal((await f.client.decide(request)).type, 'list_events');
  assert.equal(f.reads(), 1);
  assert.equal(invoked, 1);
  assert.ok(results(f.payloads[1]).every(item => item.complete === false && !item.ok));
});

test('读写混发时先取事实，同一响应的动作不能抢在结果前生效', async () => {
  for (const reverse of [true, false]) {
    const mixed = [create, ['inspect_calendar', { date }]];
    const f = fixture([reverse ? mixed.reverse() : mixed, [query]], {
      calendar: { async listEvents() { return { ok: true, data: [] }; } },
    });
    assert.equal((await f.client.decide(request)).type, 'list_events');
    assert.ok(results(f.payloads[1]).some(item => item.code === 'READ_RESULTS_FIRST'));
    assert.equal(f.reads(), 1);
  }
});

test('两次新建、特殊动作和扩展请求竞争时只有第一项通过且立即结束', async () => {
  const f = fixture([[create, ['select_calendar_create', { events: [{ ...event, title: '第二场' }] }],
    ['select_calendar_undo_write', {}], ['review_full_turn', { reason: 'other' }]]]);
  const action = await f.client.decide(request);
  assert.equal(action.type, 'create_event');
  assert.equal(action.event.title, event.title);
  assert.equal(f.payloads.length, 1);
  assert.equal(f.traces.filter(trace => trace.code === 'ACTION_ALREADY_SELECTED').length, 3);
  assert.equal(f.traces.filter(trace => trace.event === 'decision_completed').length, 1);
});

test('常规入口不随待确认内容变化，扩展档不能调旧确认绕过引用', async () => {
  const f = fixture([[query], [query], [['review_full_turn', { reason: 'planning' }]], [query]]);
  for (const state of [{}, { pending_delete: { title: '验收', eventIds: ['synthetic'] } }, {}]) {
    assert.equal((await f.client.decide({ ...request, state })).type, 'list_events');
  }
  const [first, second, , expanded] = f.payloads;
  assert.ok(first.tools.length >= 14 && first.tools.length <= 16);
  assert.ok(Buffer.byteLength(JSON.stringify(first.tools)) < 35000);
  assert.equal(JSON.stringify(first.tools), JSON.stringify(second.tools));
  assert.deepEqual(first.messages[0], second.messages[0]);
  assert.ok(expanded.tools.length > first.tools.length);
  for (const p of f.payloads) {
    assert.equal(p.parallel_tool_calls, true);
    const names = p.tools.map(t => t.function.name);
    assert.equal(names.length, new Set(names).size);
    for (const name of ['select_confirm_pending','inspect_calendar','inspect_todos','inspect_memory']) assert.ok(names.includes(name));
    assert.ok(!names.some(name => name.startsWith('select_calendar_confirm_') || name === 'select_assistant_confirm_memory'));
    assert.deepEqual(Object.keys(JSON.parse(p.messages.find(m => m.role === 'user').content)).slice(-3), ['state', 'now', 'text']);
  }
});

test('一日结果不全时禁止据此改写，补读同一日期成功才能提交', async () => {
  const inspect = ['inspect_calendar', { date }];
  let reads = 0;
  const f = fixture([[inspect, ['inspect_calendar', { date: '2027-01-06' }]], [create], [inspect], [create]], {
    calendar: { async listEvents(q) {
      assert.deepEqual(Object.keys(q), ['date']);
      return { ok: true, data: [], partial: q.date === date && ++reads === 1 };
    } },
  });
  assert.equal((await f.client.decide(request)).type, 'create_event');
  assert.equal(f.payloads.length, 4);
  assert.ok(results(f.payloads[2]).some(result => result.code === 'INCOMPLETE_CALENDAR'));
});

test('探索不接受越界日期或自选来源，拒绝后不调用日历接口', async () => {
  const f = fixture([[['inspect_calendar', { range: { startDate: date, endDate: '2027-07-01' } }],
    ['inspect_calendar', { date, calendarId: 'other' }]], [query]], { calendar: { listEvents: assert.fail } });
  assert.equal((await f.client.decide(request)).type, 'list_events');
  assert.ok(results(f.payloads[1]).every(result => result.complete === false && !result.ok));
});
