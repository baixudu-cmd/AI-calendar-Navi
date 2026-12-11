// 用合成状态检验微信仅加载相关规则，并保留钟点续接的原文核对。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { decisionInstructions } from '../next/agent/decision-instructions.mjs';
import { recoverClockClarification } from '../next/agent/fast-create.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';

test('只加载当前请求用到的规则', () => {
  const generic = decisionInstructions({ state: {}, inputOrigin: { type: 'text' } });
  assert.match(generic, /删除日程要先预览/);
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
  assert.ok(names.includes('inspect_calendar') && names.includes('select_calendar_confirm_delete')
    && names.includes('select_calendar_undo_write'));
  for (const heavy of ['select_calendar_confirm_plan', 'select_compare_availability', 'select_assistant_manage_memory',
    'select_calendar_copy_event', 'select_calendar_compare_duration', 'select_calendar_delete_events']) {
    assert.ok(!names.includes(heavy), heavy);
  }
  assert.ok(names.includes('review_full_turn'));
  const refs = payload => JSON.parse(payload.messages.find(message => message.role === 'user').content).knownRefs;
  assert.equal(refs(payloads[0]).length, 1);
  assert.notDeepEqual(refs(payloads[0]), refs(payloads[2]));
  assert.doesNotMatch(JSON.stringify(payloads[0].tools), /event-ref:[a-f0-9]{24}/);
});

test('静态工具不能撤回无回执的写入或确认不存在的删除', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const { createAgentDecisionClient } = await import('../next/agent/runner.mjs');
  const missingContext = [
    ['select_calendar_undo_write', {}, 'UNDO_UNAVAILABLE'],
    ['select_calendar_confirm_delete', { confirmed: true }, 'NO_PENDING_CONFIRMATION'],
  ];
  for (const [name, args, code] of missingContext) {
    const traces = [];
    const client = createAgentDecisionClient({
      modules, calendar: {}, inputOrigin: { type: 'text' }, onTrace: trace => traces.push(trace), maxCalls: 1,
      async complete(payload) {
        assert.ok(payload.tools.some(tool => tool.function.name === name));
        return { id: 'fixture', object: 'chat.completion', model: 'fixture', choices: [{ index: 0, finish_reason: 'tool_calls',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-missing', type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] } }] };
      },
    });
    const selected = await client.decide({ text: '处理上一步', state: {}, now: '2027-05-09T08:00:00+08:00', timezone: 'Asia/Shanghai' });
    assert.equal(selected.action, '__malformed_model_output__');
    assert.ok(traces.some(trace => trace.event === 'action_rejected' && trace.code === code));
  }
});

test('低频入口可从常规档交给扩展档，同一轮仍读原消息', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const { createAgentDecisionClient } = await import('../next/agent/runner.mjs');
  const requests = [];
  const client = createAgentDecisionClient({ modules, calendar: {}, async complete(payload) {
    requests.push(payload);
    const names = payload.tools.map(entry => entry.function.name);
    const inExtended = names.includes('select_calendar_daily_briefing');
    const name = inExtended ? 'select_calendar_daily_briefing' : 'review_full_turn';
    assert.ok(names.includes(name));
    const args = inExtended ? { briefingType: 'morning' } : { reason: 'other' };
    return { id: 'fixture', object: 'chat.completion', model: 'fixture', choices: [{ index: 0, finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: [{ id: 'briefing-' + requests.length, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] } }] };
  } });
  const action = await client.decide({ text: '发我一份早报', state: {}, now: '2027-05-09T08:00:00+08:00', timezone: 'Asia/Shanghai' });
  assert.equal(action.type, 'daily_briefing');
  assert.deepEqual(requests.map(p => p.model), ['navi-fast', 'navi-thinking']);
  assert.ok(requests[0].tools.length < requests[1].tools.length);
  const original = payload => payload.messages.find(message => message.role === 'user').content;
  assert.equal(original(requests[0]), original(requests[1]));
});

test('分行的明确钟点应随各自的事项提交，宽泛时段仍可追问', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const { createAgentDecisionClient } = await import('../next/agent/runner.mjs');
  const date = '2027-05-10';
  const handover = { title: '交接目录', date, startTime: '09:45', startTimeEvidence: '上午九点四十五' };
  const review = { title: '错别字复查', date, startTime: '14:25', startTimeEvidence: '14:25' };
  const scheduled = '明天上午九点四十五交接目录。\n当天14:25错别字复查。';
  for (const [text, rejection] of [
    [scheduled, 'CLOCK_ALREADY_PRESENT'],
    [scheduled, 'LINE_DATE_MISMATCH'],
    ['明天上午九点四十五交接目录。\n当天最早14:25错别字复查。', undefined],
  ]) {
    const traces = [];
    let calls = 0;
    const client = createAgentDecisionClient({ modules, calendar: {}, onTrace: trace => traces.push(trace),
      async complete(payload) {
        calls++;
        if (calls === 1 && rejection) {
          const context = JSON.parse(payload.messages.find(message => message.role === 'user').content);
          assert.deepEqual(context.clockEvidenceByLine.map(row => row.times[0].time), ['09:45', '14:25']);
          assert.deepEqual(context.clockEvidenceByLine.map(row => row.date), [date, date]);
        }
        const partial = calls === 1 && rejection !== 'LINE_DATE_MISMATCH';
        const args = partial ? { events: [handover], clarification: {
          missing: ['startTime'], question: '几点复查？', createDraft: { title: review.title, date },
        } } : { events: [handover, calls === 1 ? { ...review, date: '2027-05-09' } : review] };
        const name = partial ? 'select_calendar_create_and_clarify' : 'select_calendar_create_events';
        return { id: 'fixture', object: 'chat.completion', model: 'fixture', choices: [{ index: 0, finish_reason: 'tool_calls',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'create-' + calls, type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] } }] };
      } });
    const result = await client.decide({ text, state: {}, now: '2027-05-09T08:00:00+08:00', timezone: 'Asia/Shanghai' });
    assert.equal(result.type, rejection ? 'create_events' : 'create_and_clarify', JSON.stringify(traces));
    assert.equal(calls, rejection ? 2 : 1);
    assert.equal(traces.find(trace => trace.event === 'action_rejected')?.code, rejection);
  }
});

test('固定会面追问、补时间和跨日改期的系统指令与完整工具字节相同', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const { createNaviCore } = await import('../next/core/service.mjs');
  const { createMemoryRepository } = await import('../next/persistence/index.mjs');
  const { createSandbox } = await import('./sandbox.mjs');
  const now = '2026-12-10T09:00:00+08:00';
  let tick = Date.parse(now);
  const date = '2026-12-11';
  const nextDate = '2026-12-12';
  const title = '彩排核对';
  const location = '排练室';
  const scope = { tenantId: 'development', userId: 'static-tools' };
  const repository = createMemoryRepository();
  const sandbox = createSandbox({ id: 'static-tools', now }, {
    createMemorySeedLiteStore: modules.seed.createMemorySeedLiteStore,
    createMemoryWechatReminderStore: modules.reminders.createMemoryWechatReminderStore,
  });
  const payloads = [];
  const decisions = [
    context => {
      assert.equal(context.specialActionAvailability.undo, false);
      return ['select_assistant_clarify', { missing: ['startTime'], question: '你想几点开始？',
        createDraft: { title, date, preferredWindow: 'afternoon', durationMinutes: 30 } }];
    },
    context => {
      const pending = context.conversation.pending[0];
      assert.equal(pending.draft.title, title);
      return ['select_calendar_create_event', {
        continuationId: pending.id, startTime: '15:20', startTimeEvidence: '三点二十', location,
      }];
    },
    context => {
      assert.equal(context.specialActionAvailability.undo, true);
      assert.equal(context.lastCalendarWrite.title, title);
      return ['select_calendar_update_event', {
        target: { kind: 'last_event' },
        patch: { date: nextDate, startTime: '14:00', startTimeEvidence: '下午两点' },
      }];
    },
  ];
  const core = createNaviCore({
    modules, repository, clock: () => new Date(tick).toISOString(),
    calendarDirectory: {
      async getDefaultTarget() { return { calendarId: 'memory', accountId: 'memory', provider: 'feishu', timezone: 'Asia/Shanghai' }; },
      async bindAdapter() { return sandbox.calendar; },
    },
    async complete(payload) {
      const context = JSON.parse(payload.messages.find(message => message.role === 'user').content);
      if (!payload.tools) return {model:'synthetic',choices:[{message:{role:'assistant',content:JSON.stringify({
        scope: 'scheduling', outcomeStates: (context.operations || []).map(({ operationId, state }) => ({ operationId, state })), paragraphs: [],
      })}}]};
      const i = payloads.length;
      payloads.push(payload);
      assert.ok(decisions[i], '常规操作不应调用模型重判');
      const [name, args] = decisions[i](context);
      return { id: 'fixture', object: 'chat.completion', model: 'fixture', choices: [{ index: 0, finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-' + i, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] } }] };
    },
  });
  const turn = (messageId, text) => {
    tick += 5500;
    return core.handle({ scope, conversationId: 'cached', messageId, text });
  };
  const clarification = await turn('ask', '明天下午跟项目组彩排核对，预计半小时。');
  assert.equal(clarification.actionType, 'clarify');
  assert.equal(sandbox.events.length, 0);
  const created = await turn('fill', '三点二十吧，在排练室。');
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(sandbox.events.length, 1);
  const [event] = sandbox.events;
  const updated = await turn('move', '改成后天下午两点，其他照旧。');
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.deepEqual(sandbox.events.map(({ id, title, start, end, location }) => ({ id, title, start, end, location })), [{
    id: event.id, title, start: nextDate + ' 14:00', end: nextDate + ' 14:30', location,
  }]);
  assert.deepEqual(payloads.map(payload => payload.model), ['navi-fast', 'navi-fast', 'navi-fast']);
  const prefix = payload => JSON.stringify({
    instructions: payload.messages.filter(message => ['system', 'developer'].includes(message.role)),
    tools: payload.tools,
  });
  assert.equal(prefix(payloads[1]), prefix(payloads[0]));
  assert.equal(prefix(payloads[2]), prefix(payloads[0]));
  const turns = payloads.map(p => JSON.parse(p.messages.find(m => m.role === 'user').content));
  assert.equal(new Set(turns.map(turn => turn.now)).size, 3);
  assert.equal(new Set(turns.map(turn => turn.text)).size, 3);
  for (const turn of turns) assert.deepEqual(Object.keys(turn).slice(-3), ['state', 'now', 'text']);
  assert.match(prefix(payloads[0]), /clockInterpretationPolicy/u);
  assert.ok(turns.every(turn => turn.clockInterpretationPolicy === undefined));
});
