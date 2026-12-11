// 通过真实微信业务入口和合成模型选择，核对确认前后实际发生的日历写入。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAgentDecisionClient } from '../next/agent/runner.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const now = '2026-12-11T09:00:00+08:00';
const date = '2026-12-12';
const title = '展位验收会';
const event = { id: 'synthetic-event', title, start: date + ' 14:00', end: date + ' 14:30' };

// 每个场景用独立会话和内存日历，模型回执来自预定的合成工具调用。
function fixture(initialEvents = [event]) {
  const rows = structuredClone(initialEvents);
  const writes = [];
  const traces = [];
  const state = modules.state.createShortTermStateStore();
  const calendar = {
    async listEvents() { return { ok: true, data: structuredClone(rows), complete: true }; },
    async deleteEvent({ eventId }) {
      const index = rows.findIndex(record => record.id === eventId);
      assert.notEqual(index, -1);
      rows.splice(index, 1);
      writes.push(eventId);
      return { ok: true, data: { eventId } };
    },
    async createEvent() { throw Error('此测试不会新建日程'); },
    async updateEvent() { throw Error('此测试不会改期'); },
  };
  let nextMessage = 0;
  const send = (text, decisions) => {
    const decisionClient = createAgentDecisionClient({
      modules, calendar, onTrace: trace => traces.push(trace),
      async complete(payload) {
        if (!payload.tools) return { choices: [{ message: { content: '{}' } }] };
        const context = JSON.parse(payload.messages.find(item => item.role === 'user').content);
        const decision = decisions.shift();
        if (!decision) throw Error('产生了额外的模型决策');
        const [toolName, args] = typeof decision === 'function' ? decision(context) : decision;
        return {
          id: 'synthetic', object: 'chat.completion', model: 'synthetic',
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{
            id: 'call-' + decisions.length, type: 'function', function: {
              name: 'select_' + toolName.replaceAll('.', '_'), arguments: JSON.stringify(args),
            },
          }] } }],
        };
      },
    });
    return modules.api.handleCalendarAgentRequest({
      text, now, timezone: 'Asia/Shanghai', presentation: 'wechat',
      messageId: 'synthetic-message-' + ++nextMessage, calendar, state, decisionClient,
    });
  };
  const preview = () => send('把明天下午的展位验收会删掉', [['calendar.delete_event', {
    target: { kind: 'event_query', date, title }, confirmed: true,
  }]]);
  return { rows, writes, traces, state, send, preview };
}

// 提供本轮的真实预览引用，不把日历编号当作权限。
function confirm(context, confirmed = true, itemNumbers) {
  const confirmationRef = context.confirmationCandidates.find(item => item.kind === 'delete').ref;
  return ['calendar.confirm_delete', { confirmed, confirmationRef, ...(itemNumbers ? { itemNumbers } : {}) }];
}

test('微信首次删除只预览，用户口语确认后才写入原日程', async () => {
  const f = fixture();
  const preview = await f.preview();
  assert.match(preview.reply, /要删掉这场日程吗/);
  assert.deepEqual(f.writes, []);
  const result = await f.send('嗯删了吧', [context => confirm(context)]);
  assert.equal(result.ok, true, result.reply);
  assert.match(result.reply, /取消了.+展位验收会/);
  assert.deepEqual(f.writes, [event.id]);
  assert.equal(f.state.snapshot().pending_delete, undefined);
});

test('否定、假设与删备注都不能执行旧删除确认', async () => {
  for (const source of ['如果把明天那场删了会怎样？', '我只要删备注', '那场还是留着吧']) {
    const f = fixture();
    await f.preview();
    await f.send(source, [context => confirm(context), ['assistant.reply', { kind: 'discuss' }]]);
    assert.ok(f.traces.some(trace => trace.code === 'DELETE_CONFIRMATION_UNVERIFIED'), source);
    assert.deepEqual(f.writes, [], source);
  }
  const f = fixture();
  await f.preview();
  await f.send('那场先留着吧', [context => confirm(context, false)]);
  assert.deepEqual(f.writes, []);
  assert.equal(f.state.snapshot().pending_delete, undefined);
});

test('删除确认不能借用旧引用或删除确认前已经改期的场次', async () => {
  const f = fixture();
  await f.preview();
  const old = 'confirm:' + '0'.repeat(24);
  await f.send('删了吧', [['calendar.confirm_delete', { confirmed: true, confirmationRef: old }], ['assistant.reply', { kind: 'discuss' }]]);
  assert.ok(f.traces.some(trace => trace.event === 'action_rejected'));
  assert.deepEqual(f.writes, []);

  const g = fixture();
  await g.preview();
  g.rows[0].start = date + ' 15:00';
  g.rows[0].end = date + ' 15:30';
  const changed = await g.send('嗯删了吧', [context => confirm(context)]);
  assert.equal(changed.ok, false, changed.reply);
  assert.deepEqual(g.writes, []);
});

test('有两个待删日程时只能删除原话选中的一场', async () => {
  const other = { ...event, id: 'synthetic-other', start: date + ' 16:00', end: date + ' 16:30' };
  for (const itemNumbers of [undefined, [1], [2]]) {
    const f = fixture([event, other]);
    await f.preview();
    const decisions = [context => confirm(context, true, itemNumbers)];
    if (!itemNumbers || itemNumbers[0] === 1) decisions.push(['assistant.reply', { kind: 'discuss' }]);
    await f.send('那就删第 2 场好了', decisions);
    assert.deepEqual(f.writes, itemNumbers?.[0] === 2 ? [other.id] : []);
  }
});
