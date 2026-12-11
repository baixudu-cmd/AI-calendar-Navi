// 用合成状态检验微信仅加载相关规则，并保留钟点续接的原文核对。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { decisionInstructions } from '../next/agent/decision-instructions.mjs';
import { recoverClockClarification } from '../next/agent/fast-create.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';

test('只加载当前请求用到的规则', () => {
  const generic = decisionInstructions({ state: {}, inputOrigin: { type: 'text' } });
  assert.match(generic, /单场删除必须有本轮明确授权/);
  for (const rule of [/按当前方案的编号/, /已确认简称只取/, /图片有附言/, /用 pendingCombinedOperations/, /补充时只续原对象/]) {
    assert.doesNotMatch(generic, rule);
  }
  const scenarios = [
    [{ state: { pending_plan: {} } }, /按当前方案的编号/],
    [{ state: { pending_memory: {} } }, /已确认简称只取/],
    [{ inputOrigin: { type: 'image_text' } }, /图片有附言/],
    [{ pendingCombinedOperations: [{}] }, /用 pendingCombinedOperations/],
    [{ conversation: { pending: [{}] } }, /补充时只续原对象/],
  ];
  for (const [context, expected] of scenarios) {
    const instructions = decisionInstructions(context);
    assert.match(instructions, expected);
    for (const [, irrelevant] of scenarios) if (irrelevant !== expected) assert.doesNotMatch(instructions, irrelevant);
  }
});

test('只有已绑定的待补事项可从本轮独立钟点恢复', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const hasEvidence = modules.tool.hasStartTimeEvidence;
  const action = { type: 'clarify', missing: ['startTime'] };
  const context = { text: '下午四点吧', currentDate: '2027-05-09', now: '2027-05-09T08:00:00+08:00', timezone: 'Asia/Shanghai' };
  const pending = { id: 'current', missing: ['startTime'], draft: { title: '取书', date: '2027-05-11' } };
  assert.deepEqual(recoverClockClarification(action, context, pending, hasEvidence),
    { continuationId: 'current', startTime: '16:00', startTimeEvidence: '下午四点' });
  assert.equal(recoverClockClarification(action, context, undefined, hasEvidence), undefined);
  assert.equal(recoverClockClarification(action, { ...context, text: '下午四点，顺便提醒我取快递' }, pending, hasEvidence), undefined);
  assert.equal(recoverClockClarification(action, context, { ...pending, confirmationExpired: true }, hasEvidence), undefined);
});

test('只在完整核实单场条件新建时省掉模型选择', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const { createAgentDecisionClient } = await import('../next/agent/runner.mjs');
  let calls = 0;
  const client = createAgentDecisionClient({
    modules,
    calendar: {},
    complete: async () => {
      calls++;
      return { id: 'synthetic', object: 'chat.completion', model: 'synthetic',
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
          { id: 'tool-1', type: 'function', function: { name: 'select_assistant_clarify',
            arguments: JSON.stringify({ missing: ['startTime'], question: '你想几点开始？' }) } },
        ] } }] };
    },
  });
  const request = { state: {}, now: '2027-05-09T08:00:00+08:00', timezone: 'Asia/Shanghai' };
  const select = await client.decide({ ...request, text: 'Create "Venue review" tomorrow at 16:30 if I am free.' });
  assert.equal(select.type, 'create_event');
  assert.equal(select.event.startTime, '16:30');
  assert.equal(calls, 0);
  const noon = await client.decide({ ...request, text: '如果有空，明天上午12点新建「约稿」' });
  assert.equal(noon.type, 'create_event');
  assert.equal(noon.event.date, '2027-05-10');
  assert.equal(noon.event.startTime, '12:00');
  const midnight = await client.decide({ ...request, text: '如果有空，下周四晚上12点新建「夜班交接」' });
  assert.equal(midnight.type, 'create_event');
  assert.equal(midnight.event.date, '2027-05-14');
  assert.equal(midnight.event.startTime, '00:00');
  const range = await client.decide({ ...request, text: '如果有空，明天晚上11点到晚上12点新建「夜班交接」' });
  assert.equal(range.type, 'create_event');
  assert.equal(range.event.endDate, '2027-05-11');
  assert.equal(range.event.endTime, '00:00');
  assert.equal(calls, 0);
  const incomplete = await client.decide({ ...request, text: 'Create "Venue review" tomorrow if I am free.' });
  assert.equal(incomplete.type, 'clarify');
  assert.equal(calls, 1);
});

test('会话编号只进上下文，工具定义保持相同，越界引用转慢档重核', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const { createAgentDecisionClient } = await import('../next/agent/runner.mjs');
  const payloads = [];
  const traces = [];
  function client() {
    return createAgentDecisionClient({
      modules,
      calendar: {},
      inputOrigin: { type: 'text' },
      onTrace: trace => traces.push(trace),
      complete: async payload => {
        payloads.push(payload);
        const name = payloads.length === 1 ? 'select_calendar_update_event' : 'select_assistant_clarify';
        const args = payloads.length === 1
          ? { target: { kind: 'context_event', ref: 'event-ref:000000000000000000000000' }, patch: { startTime: '15:00' } }
          : { missing: ['startTime'], question: '你想几点开始？' };
        return { id: 'fixture', object: 'chat.completion', model: 'fixture', choices: [{ index: 0, finish_reason: 'tool_calls',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + payloads.length, type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] } }] };
      },
    });
  }
  const request = { now: '2027-05-09T08:00:00+08:00', timezone: 'Asia/Shanghai', text: '那场改到下午三点' };
  for (const eventId of ['first', 'second']) {
    const selected = await client().decide({ ...request, state: { last_event: { eventId, title: '取书', date: '2027-05-11', startTime: '11:30' } } });
    assert.notEqual(selected.type, 'update_event');
  }
  assert.deepEqual(payloads.map(payload => payload.model), ['navi-fast', 'navi-thinking', 'navi-fast']);
  assert.ok(traces.some(trace => trace.event === 'action_rejected'));
  assert.deepEqual(payloads[0].tools, payloads[2].tools);
  const names = payloads[0].tools.map(tool => tool.function.name);
  assert.ok(!names.includes('inspect_calendar') && !names.includes('select_calendar_confirm_delete')
    && !names.includes('select_calendar_confirm_plan') && !names.includes('select_compare_availability'));
  const refs = payload => JSON.parse(payload.messages.find(message => message.role === 'user').content).knownRefs;
  assert.equal(refs(payloads[0]).length, 1);
  assert.notDeepEqual(refs(payloads[0]), refs(payloads[2]));
  assert.doesNotMatch(JSON.stringify(payloads[0].tools), /event-ref:[a-f0-9]{24}/);
});
