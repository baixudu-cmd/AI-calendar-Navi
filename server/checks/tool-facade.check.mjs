// 用合成会话同时走模型入口和旧合同，比较校验后的业务动作，不连接真实日历或发送微信。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveFacade } from '../next/agent/tool-facade.mjs';
import { loadLegacyCore, prepareCoreAction } from '../next/core/legacy-loader.mjs';
import { confirmationContext } from '../next/legacy/state/confirmation-context.js';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const now = '2026-12-12T00:15:00Z';
const date = '2026-12-13';
const first = { title: '看样品', date, startTime: '10:00', startTimeEvidence: '10:00' };
const second = { title: '调设备', date, startTime: '16:30', startTimeEvidence: '16:30' };
const state = {
  pending_memory: { id: 'habit', expiresAt: Date.parse(now) + 1000 },
  pending_conflict: { alternatives: [{ startTime: '16:30' }] },
  pending_delete: { title: first.title },
  pending_plan: { id: 'plan:synthetic', status: 'draft', expiresAt: Date.parse(now) + 1000 },
  pending_image_draft: { previewedAt: now, previewId: 'preview-id', items: [first, second] },
  pending_schedule: { options: [{ startTime: '10:00' }] },
};
const request = { now, state, text: '明天 10:00 看样品，16:30 调设备', timezone: 'Asia/Shanghai' };
const context = { state, confirmationCandidates: confirmationContext(state, now) };

// 既对照入参，也比较执行器实际接收的动作，防止两边都被拒绝时误判为通过。
function equivalent(name, args, toolName, expected) {
  const call = resolveFacade(name, args, context);
  const previous = { toolName, arguments: expected };
  assert.deepEqual(call, previous);
  const action = prepareCoreAction(modules, call, request);
  assert.ok(action.type, JSON.stringify(action));
  assert.deepEqual(action, prepareCoreAction(modules, previous, request));
}

test('六类确认按当轮引用分流，拒绝和同意都保留原有动作', () => {
  const routes = [
    ['memory', 'assistant.confirm_memory', {}],
    ['delete', 'calendar.confirm_delete', { itemNumbers: [2] }],
    ['conflict', 'calendar.confirm_create', { optionNumber: 1 }],
    ['schedule', 'calendar.confirm_schedule', { optionNumber: 2 }],
    ['image', 'calendar.confirm_image_preview', { items: [{ number: 2, startTime: '16:30', startTimeEvidence: '16:30' }] }],
    ['plan', 'calendar.confirm_plan', { taskChanges: [{ id: 'task:1', startTime: '10:00', startTimeEvidence: '10:00' }] }],
  ];
  for (const [kind, toolName, fields] of routes) {
    const confirmationRef = context.confirmationCandidates.find(candidate => candidate.kind === kind).ref;
    for (const confirmed of [true, false]) {
      const changes = confirmed ? fields : {};
      const args = { confirmed, confirmationRef, ...changes };
      equivalent('select_confirm_pending', args, toolName,
        kind === 'plan' ? { planId: state.pending_plan.id, confirmed, ...changes } : args);
    }
  }
});

test('拒绝跨场景参数、旧引用、重复引用、无效草案和模型提供的方案编号', () => {
  const confirm = (kind, changes, ctx = context) => resolveFacade('select_confirm_pending', {
    confirmationRef: context.confirmationCandidates.find(candidate => candidate.kind === kind)?.ref,
    confirmed: true, ...changes,
  }, ctx);
  for (const [kind, changes] of [
    ['delete', { optionNumber: 1 }], ['image', { itemNumbers: [1] }],
    ['conflict', { confirmed: false, optionNumber: 1 }], ['memory', { confirmed: 1 }],
    ['plan', { planId: 'plan:other' }], ['schedule', { confirmationRef: 'stale' }],
    ['draft', {}], ['conflict', { confirmationRef: '' }],
  ]) assert.throws(() => confirm(kind, changes));
  assert.throws(() => confirm('image', {}, { confirmationCandidates: context.confirmationCandidates.concat(context.confirmationCandidates) }));
  const expired = { ...context, confirmationCandidates: confirmationContext(state, '2026-12-12T01:00:00Z') };
  for (const kind of ['memory', 'plan', 'image']) assert.throws(() => confirm(kind, {}, expired));
});

test('单场、多场、重复、独立提醒和一场已定另一场待补都等价于原合同', () => {
  const name = 'select_calendar_create';
  equivalent(name, { events: [first] }, 'calendar.create_event', first);
  const withReminder = { ...first, reminderAtStart: true, reminderMinutes: [5, 10] };
  equivalent(name, { events: [withReminder] }, 'calendar.create_event', withReminder);
  equivalent(name, { events: [first, second] }, 'calendar.create_events', { events: [first, second] });
  const series = { ...first, recurrence: { frequency: 'monthly', count: 3 } };
  equivalent(name, { events: [series] }, 'calendar.create_recurring_event', series);
  equivalent(name, { events: [{ ...first, kind: 'reminder' }] }, 'calendar.create_reminder', first);
  const partial = { events: [first], clarification: { missing: ['startTime'], question: '几点？', createDraft: { title: '检查展台', date } } };
  equivalent(name, partial, 'calendar.create_and_clarify', partial);
});

test('六种待办操作保留编号、来源、提醒时刻与投递门禁', () => {
  const name = 'select_manage_todo';
  const add = { title: first.title, date, priority: 2 };
  equivalent(name, { operation: 'add', ...add }, 'assistant.remember_todo', add);
  const remind = { title: first.title, reminderAt: date + ' 10:00', startTimeEvidence: '10:00' };
  equivalent(name, { operation: 'remind', ...remind }, 'assistant.remind_todo', remind);
  for (const args of [
    { operation: 'complete', target: { itemNumbers: [1, 3] } },
    { operation: 'delete', target: { seedId: 'seed:2' } },
    { operation: 'update', target: { itemNumber: 2 }, patch: { title: '改好设备' } },
  ]) equivalent(name, args, 'assistant.manage_todos', args);
  const gate = { specialActionAvailability: { finishTodoReminder: true } };
  for (const operation of ['complete', 'delete']) {
    const args = { operation: 'finish_reminder', finishOperation: operation };
    assert.deepEqual(resolveFacade(name, args, gate), { toolName: 'todo.finish_reminder', arguments: { operation } });
    assert.throws(() => resolveFacade(name, args, context));
    assert.throws(() => resolveFacade(name, { ...args, target: { itemNumber: 1 } }, gate));
  }
});

test('查询、对话、改期和请求删除都沿用原有动作', () => {
  const range = { startDate: date, endDate: '2026-12-16' };
  equivalent('select_query_schedule', { scope: 'calendar', date }, 'calendar.list_events', { date });
  equivalent('select_query_schedule', { scope: 'agenda', range }, 'assistant.review_agenda', { range });
  equivalent('select_query_schedule', { scope: 'todos' }, 'assistant.status_overview', {});
  for (const args of [{ kind: 'acknowledge' }, { kind: 'discuss', query: { date } }]) {
    equivalent('select_reply', args, 'assistant.reply', args);
  }
  for (const kind of ['scope_decline', 'dismiss_context']) equivalent('select_reply', { kind }, 'assistant.' + kind, {});
  const selection = { target: { kind: 'last_event' } };
  const update = { ...selection, patch: { startTime: '16:30' } };
  equivalent('select_calendar_update', update, 'calendar.update_event', update);
  equivalent('select_calendar_delete', selection, 'calendar.delete_event', selection);
});

test('拒绝冲突和越权参数，原合同仍核对时间证据、日期和重复规则', () => {
  for (const [name, args] of [
    ['select_calendar_create', { events: [] }], ['select_calendar_create', { events: [first, { ...second, kind: 'reminder' }] }],
    ['select_calendar_create', { events: [{ ...first, recurrence: { frequency: 'daily' } }, second] }],
    ['select_calendar_create', { events: [{ ...first, kind: 'reminder', reminderAtStart: false }] }],
    ['select_calendar_create', { events: [{ ...first, eventId: 'fabricated' }] }],
    ['select_calendar_delete', { target: { kind: 'last_event' }, confirmed: true }],
    ['select_calendar_delete', { target: { kind: 'last_event', eventId: 'fabricated' } }],
    ['select_calendar_update', { target: { kind: 'last_event' }, patch: { title: '变更', eventId: 'fabricated' } }],
    ['select_manage_todo', { operation: 'delete', target: { itemNumber: 1 }, patch: { title: '变更' } }],
    ['select_query_schedule', { scope: 'todos', date }], ['select_query_schedule', { scope: 'calendar', forDecision: true }],
    ['select_reply', { kind: 'scope_decline', query: { date } }], ['select_reply', { kind: 'dismiss_context', confirmed: true }],
  ]) assert.throws(() => resolveFacade(name, args, context));
  for (const fields of [{ startTime: '08:00' }, { date: '2026-02-30' }, { recurrence: { frequency: 'times' } }]) {
    const call = resolveFacade('select_calendar_create', { events: [{ ...first, ...fields }] }, context);
    assert.equal(prepareCoreAction(modules, call, request).action, '__tool_schema_rejected__');
  }
});

test('微信核销只引用服务端的待办提醒回执，无回执就拒绝', async () => {
  const { createAgentDecisionClient } = await import('../next/agent/runner.mjs');
  for (const delivered of [false, true]) {
    const traces = [];
    const client = createAgentDecisionClient({
      modules, calendar: {}, modelRequest: { toolProtocol: 'facade' }, limits: { maxModelCalls: 1 },
      reminderFollowUp: delivered ? { todo: { seedId: 'synthetic-seed' }, title: first.title, start: date + ' 10:00' } : undefined,
      onTrace: trace => traces.push(trace),
      async complete(payload) {
        const name = 'select_manage_todo';
        const spec = payload.tools.find(tool => tool.function.name === name);
        assert.ok(spec.function.parameters.properties.operation.enum.includes('finish_reminder'));
        return { id: 'synthetic', model: 'synthetic', object: 'chat.completion', choices: [{
          index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{
            id: 'synthetic-call', type: 'function', function: { name, arguments: JSON.stringify({
              operation: 'finish_reminder', finishOperation: 'complete',
            }) },
          }] },
        }] };
      },
    });
    const action = await client.decide({ ...request, state: {}, text: '已经做完了' });
    if (delivered) assert.deepEqual(action, { type: 'manage_todos', operation: 'complete', target: { seedId: 'synthetic-seed' } });
    else {
      assert.equal(action.type, undefined);
      assert.ok(traces.some(trace => trace.event === 'action_rejected'));
    }
  }
});
