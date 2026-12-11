// 待办备注贯穿合同、存储、重启与排期；全部测试使用合成事项和隔离文件。
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeDecision } from '../src/contract/index.js';
import { TODO_NOTES_MAX_LENGTH } from '../src/contract/todo-notes.js';
import { validateToolCall } from '../src/tool-contract/validator.js';
import { toolCallToCalendarAction } from '../src/tool-contract/adapter.js';
import { TOOL_SCHEMAS } from '../src/tool-contract/schemas.js';
import { createFileSeedLiteStore, createMemorySeedLiteStore, type SeedLiteStore } from '../src/seed-lite/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { captureSeedLite, executeTodoInboxAction } from '../src/agent-api/todo-inbox.js';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { projectDialogueFacts } from '../src/dialogue/reply-facts.js';

const sourceText = '整理发票，备注R37';
// 文件测试仅使用本工作副本下的新合成目录，不访问用户保存的数据。
async function fileStore() {
  const root = join(process.cwd(), 'synthetic', 'todo-notes');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'case-'));
  return { store: createFileSeedLiteStore(join(directory, 'seed.json')), path: join(directory, 'seed.json') };
}
// 用固定决策和空日历生成草案，任何日历写操作都会立即报错。
function fixture(seedStore: SeedLiteStore) {
  const state = createShortTermStateStore();
  let writes = 0, sequence = 0;
  const reject = async () => { writes++; throw Error('测试禁止写日历'); };
  return { state, get writes() { return writes; }, request: (decision: unknown) => handleCalendarAgentRequest({
    text: sourceText, state, seedStore, requestId: `notes-${++sequence}`, now: '2026-11-03T00:00:00Z',
    decisionClient: { decide: async () => decision },
    calendar: { listEvents: async () => ({ ok: true, data: [] }), createEvent: reject, updateEvent: reject, deleteEvent: reject },
  }) };
}

describe('待办备注合同', () => {
  it.each(['R37', '先核对税号\n再交财务', 'x'.repeat(TODO_NOTES_MAX_LENGTH), ''])('工具与内部合同都保留合法备注', notes => {
    const result = validateToolCall({ toolName: 'assistant.remember_todo', arguments: { title: '整理发票', notes } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(toolCallToCalendarAction(result.call)).toMatchObject({ notes });
    expect(normalizeDecision({ type: 'remember_todo', title: '整理发票', notes })).toMatchObject({ ok: true, action: { notes } });
    expect(validateToolCall({ toolName: 'assistant.manage_todos', arguments: { operation: 'update', target: { title: '整理发票' }, patch: { notes } } })).toMatchObject({ ok: true, call: { arguments: { patch: { notes } } } });
    expect(normalizeDecision({ type: 'manage_todos', operation: 'update', target: { title: '整理发票' }, patch: { notes } })).toMatchObject({ ok: true, action: { patch: { notes } } });
  });
  it.each([null, 37, {}, 'x'.repeat(TODO_NOTES_MAX_LENGTH + 1)])('拒绝非法备注且不夹带标题更新', notes => {
    expect(validateToolCall({ toolName: 'assistant.remember_todo', arguments: { title: '整理发票', notes } }).ok).toBe(false);
    expect(validateToolCall({ toolName: 'assistant.manage_todos', arguments: { operation: 'update', target: { title: '整理发票' }, patch: { title: '新标题', notes } } }).ok).toBe(false);
    expect(normalizeDecision({ type: 'remember_todo', title: '整理发票', notes })).toMatchObject({ ok: true, action: { type: 'clarify' } });
    expect(normalizeDecision({ type: 'manage_todos', operation: 'update', target: { title: '整理发票' }, patch: { title: '新标题', notes } })).toMatchObject({ ok: true, action: { type: 'clarify' } });
  });
  it('两个工具Schema使用同一备注长度上限', () => {
    expect(TOOL_SCHEMAS['assistant.remember_todo'].parameters.properties?.notes).toMatchObject({ type: 'string', maxLength: TODO_NOTES_MAX_LENGTH });
    expect(TOOL_SCHEMAS['assistant.manage_todos'].parameters.properties?.patch && (TOOL_SCHEMAS['assistant.manage_todos'].parameters.properties.patch as any).properties.notes).toMatchObject({ type: 'string', maxLength: TODO_NOTES_MAX_LENGTH });
  });
});

describe('待办备注持久与续改', () => {
  it.each(['memory', 'file'])('%s存储保留备注并在重复新增时只更新明确的新备注', async type => {
    const file = type === 'file' ? await fileStore() : undefined;
    const store = file?.store ?? createMemorySeedLiteStore();
    const item = await store.add({ title: '整理发票', notes: 'R37', sourceText });
    expect(await store.add({ title: item.title, sourceText: '后来原文' })).toEqual(item);
    expect(await store.add({ title: item.title, notes: 'R38', sourceText: '第三次原文' })).toEqual({ ...item, notes: 'R38' });
    if (file) expect((await createFileSeedLiteStore(file.path).list())[0]).toEqual({ ...item, notes: 'R38' });
    await store.update([item.seedId], { notes: '' });
    expect((await store.list())[0]).not.toHaveProperty('notes');
    await store.update([item.seedId], { notes: 'R39' });
    const cleared = await store.add({ title: item.title, notes: '' });
    expect(cleared).not.toHaveProperty('notes');
    expect(cleared.sourceText).toBe(sourceText);
  });
  it.each([null, 37, 'x'.repeat(TODO_NOTES_MAX_LENGTH + 1)])('非法存储输入不能改写原记录', async notes => {
    const store = createMemorySeedLiteStore([{ seedId: 'seed_invoice', title: '整理发票', notes: 'R37' }]);
    await expect(store.add({ title: '整理发票', notes } as any)).rejects.toThrow('备注');
    await expect(store.update(['seed_invoice'], { title: '已改', notes } as any)).rejects.toThrow('备注');
    expect(await store.list()).toEqual([{ seedId: 'seed_invoice', title: '整理发票', notes: 'R37' }]);
  });
  it.each([false, true])('捕获与重启、更新、清除备注保持一致：store=%s', async useStore => {
    const state = createShortTermStateStore(), seedStore = useStore ? createMemorySeedLiteStore() : undefined;
    const input = { title: '整理发票', notes: 'R37', sourceText, createdAt: undefined, state, seedStore };
    const original = await captureSeedLite(input);
    await captureSeedLite({ ...input, notes: 'R38' });
    const restarted = createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot())));
    expect(restarted.snapshot().seed_items?.[0]).toMatchObject({ seedId: original.seedId, notes: 'R38', sourceText });
    await executeTodoInboxAction({ type: 'manage_todos', operation: 'update', target: { seedId: original.seedId }, patch: { notes: '' } }, seedStore, restarted);
    expect(restarted.snapshot().seed_items?.[0]).not.toHaveProperty('notes');
    expect(restarted.snapshot().seed_items?.[0].sourceText).toBe(sourceText);
  });
  it('旧事项不从原文猜备注，回复事实仅保留明确备注', () => {
    const state = createShortTermStateStore({ seed_items: [{ seedId: 'seed_old', title: '旧事项', sourceText }, { seedId: 'seed_new', title: '整理发票', sourceText, notes: 'R37' }] });
    const todos = state.snapshot().seed_items!;
    expect(todos[0]).not.toHaveProperty('notes');
    const facts = projectDialogueFacts({ request: '查看待办', timezone: 'Asia/Shanghai', now: '2026-11-03T00:00:00Z', actionTypes: [], operations: [], events: [], writes: [], queries: [], todos, state: state.snapshot(), fallbackReply: '' });
    expect(facts.todos[1]).toMatchObject({ notes: 'R37' });
    expect(facts.todos[0]).not.toHaveProperty('notes');
    expect(facts.todos[1]).not.toHaveProperty('sourceText');
  });
});

describe('备注随待办进入排期', () => {
  it.each(['target', 'sourceIds', 'fallback'])('单日%s入口继承保存的备注', async entry => {
    const store = createMemorySeedLiteStore([{ seedId: 'seed_invoice', title: '整理发票', notes: 'R37', durationMinutes: 30 }]);
    const f = fixture(store);
    const result = await f.request({ type: 'propose_schedule', date: '2026-11-04', items: entry === 'target' ? [{ target: { seedId: 'seed_invoice' } }] : entry === 'sourceIds' ? [{ title: '整理发票', sourceIds: ['seed_invoice'] }] : [] });
    expect(result.ok).toBe(true);
    for (const option of f.state.snapshot().pending_schedule!.options) expect(option.items[0].notes).toBe('R37');
    expect(f.writes).toBe(0);
  });
  it('单日模型明确新备注优先，原待办继续保留旧备注', async () => {
    const store = createMemorySeedLiteStore([{ seedId: 'seed_invoice', title: '整理发票', notes: 'R37', durationMinutes: 30 }]);
    const f = fixture(store);
    expect((await f.request({ type: 'propose_schedule', date: '2026-11-04', items: [{ target: { seedId: 'seed_invoice' }, notes: 'R38' }] })).ok).toBe(true);
    expect(f.state.snapshot().pending_schedule!.options[0].items[0].notes).toBe('R38');
    expect((await store.list())[0].notes).toBe('R37');
    expect(f.writes).toBe(0);
  });
  it('实际入口把结构化备注保存到Seed', async () => {
    const store = createMemorySeedLiteStore(), f = fixture(store);
    expect((await f.request({ type: 'remember_todo', title: '整理发票', notes: 'R37' })).ok).toBe(true);
    expect((await store.list())[0]).toMatchObject({ title: '整理发票', notes: 'R37', sourceText });
    expect(f.state.snapshot().seed_items?.[0].notes).toBe('R37');
    expect(f.writes).toBe(0);
  });
});

import { proposeRangePlan, confirmRangePlan } from '../src/agent-api/range-planning.js';
import type { EventDraft } from '../src/contract/index.js';
// 多日方案确认仅记录到数组，测试不会调用任何真实日历写入。
function rangeFixture(status?: 'shelved') {
  const state = createShortTermStateStore(), created: EventDraft[] = [];
  const seedStore = createMemorySeedLiteStore([{ seedId: 'seed_invoice', title: '整理发票', durationMinutes: 30, notes: 'R37', ...(status ? { status } : {}) }]);
  const calendar = { listEvents: async () => ({ ok: true as const, data: [] }), createEvent: async () => { throw Error('测试禁止写日历'); }, updateEvent: async () => { throw Error('测试禁止写日历'); }, deleteEvent: async () => { throw Error('测试禁止写日历'); } };
  const now = '2026-11-03T00:00:00Z';
  return { state, seedStore, calendar, now, created, preview: (tasks?: any[]) => proposeRangePlan({ action: { type: 'plan_range', startDate: '2026-11-04', endDate: '2026-11-05', ...(tasks ? { tasks } : {}) }, state, seedStore, calendar, now }) };
}

describe('多日方案保留来源备注', () => {
  it.each([undefined, 'R38', ''])('显式来源任务继承缺失备注，并尊重本轮备注%s', async notes => {
    const f = rangeFixture(), expected = notes ?? 'R37';
    const result = await f.preview([{ id: 'invoice', title: '整理发票', durationMinutes: 30, sourceIds: ['seed_invoice'], ...(notes !== undefined ? { notes } : {}) }]);
    expect(result.ok).toBe(true);
    expect(f.state.snapshot().pending_plan?.tasks[0].notes).toBe(expected);
    expect(f.state.snapshot().pending_plan?.items[0].notes).toBe(expected);
    const restored = createShortTermStateStore(JSON.parse(JSON.stringify(f.state.snapshot())));
    expect(restored.snapshot().pending_plan?.items[0].notes).toBe(expected);
    const confirmed = await confirmRangePlan({ action: { type: 'confirm_plan', confirmed: true, planId: restored.snapshot().pending_plan!.id }, ...f, state: restored, save: async () => {}, execute: async event => { f.created.push(event); return { ok: true, calendarChanged: true, actionType: 'create_event', requestId: 'synthetic', reply: '合成成功' }; } });
    expect(confirmed.ok).toBe(true);
    expect(f.created[0].notes).toBe(expected);
    expect((await f.seedStore.list())[0].notes).toBe('R37');
  });
  it('默认待办转换保留备注', async () => {
    const f = rangeFixture();
    expect((await f.preview()).ok).toBe(true);
    expect(f.state.snapshot().pending_plan?.tasks[0].notes).toBe('R37');
    expect(f.state.snapshot().pending_plan?.items[0].notes).toBe('R37');
    expect(f.created).toHaveLength(0);
  });
  it.each(['missing', 'shelved'])('来源%s时不借用其他待办备注', async kind => {
    const f = rangeFixture(kind === 'shelved' ? 'shelved' : undefined);
    const result = await f.preview([{ id: 'invoice', title: '整理发票', durationMinutes: 30, sourceIds: [kind === 'missing' ? 'seed_missing' : 'seed_invoice'] }]);
    expect(result.ok).toBe(true);
    expect(f.state.snapshot().pending_plan?.tasks[0]).not.toHaveProperty('notes');
    expect(f.state.snapshot().pending_plan?.items[0]).not.toHaveProperty('notes');
    expect(f.created).toHaveLength(0);
  });
  it('单日转多日草案继续保留备注', async () => {
    const f = fixture(createMemorySeedLiteStore([{ seedId: 'seed_invoice', title: '整理发票', notes: 'R37', durationMinutes: 300, splitAllowed: true, minBlockMinutes: 30 }]));
    const result = await f.request({ type: 'propose_schedule', date: '2026-11-04', items: [{ target: { seedId: 'seed_invoice' } }] });
    expect(result.ok).toBe(true);
    expect(result.actionType).toBe('plan_range');
    expect(f.state.snapshot().pending_plan?.tasks[0].notes).toBe('R37');
    expect(f.state.snapshot().pending_plan?.items.every(item => item.notes === 'R37')).toBe(true);
    expect(f.writes).toBe(0);
  });
});

// 单日确认只写入合成数组，以入口请求验证空串不会恢复来源待办的旧备注。
function singleDayNotesFixture() {
  let state = createShortTermStateStore(), sequence = 0;
  const seedStore = createMemorySeedLiteStore([{ seedId: 'seed_invoice', title: '整理发票', notes: '旧备注R37', durationMinutes: 30 }]);
  const created: EventDraft[] = [];
  const calendar = {
    listEvents: async () => ({ ok: true as const, data: [] }),
    createEvent: async (event: EventDraft) => { created.push(event); return { ok: true as const, data: { id: `synthetic:${created.length}`, title: event.title, start: `${event.date} ${event.startTime}`, end: `${event.date} ${event.endTime}`, notes: event.notes } }; },
    updateEvent: async () => { throw Error('禁止修改日历'); },
    deleteEvent: async () => { throw Error('禁止删除日历'); },
  };
  return { get state() { return state; }, seedStore, created,
    restart() { state = createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot()))); },
    request: (decision: unknown) => handleCalendarAgentRequest({ text: '按指定备注安排发票', requestId: `synthetic-clear-${++sequence}`, now: '2026-11-03T00:00:00Z', state, seedStore, calendar, decisionClient: { decide: async () => decision } }),
  };
}
// 先走模型工具合同，再把标准动作交给实际请求入口。
function scheduleToolAction(toolName: string, args: unknown) {
  const checked = validateToolCall({ toolName, arguments: args });
  expect(checked.ok).toBe(true);
  if (!checked.ok) throw Error('合成工具未通过校验');
  return toolCallToCalendarAction(checked.call);
}

describe('单日空备注明确覆盖', () => {
  it('引用有备注的Seed提案时保留显式空串，重启与确认都不恢复旧备注', async () => {
    const f = singleDayNotesFixture();
    const action = scheduleToolAction('calendar.propose_schedule', { date: '2026-11-04', items: [{ target: { seedId: 'seed_invoice' }, notes: '' }] });
    expect((await f.request(action)).ok).toBe(true);
    for (const option of f.state.snapshot().pending_schedule!.options) expect(option.items[0].notes).toBe('');
    f.restart();
    expect(f.state.snapshot().pending_schedule!.options[0].items[0].notes).toBe('');
    expect((await f.request({ type: 'confirm_schedule', confirmed: true })).ok).toBe(true);
    expect(f.created[0].notes).toBe('');
  });
  it('重排挂起方案时保留空串，再次省略备注也不恢复Seed旧备注', async () => {
    const f = singleDayNotesFixture();
    expect((await f.request({ type: 'propose_schedule', date: '2026-11-04', items: [{ target: { seedId: 'seed_invoice' } }] })).ok).toBe(true);
    expect(f.state.snapshot().pending_schedule!.options[0].items[0].notes).toBe('旧备注R37');
    const update = scheduleToolAction('calendar.propose_schedule', { contextRef: 'pending_schedule', date: '2026-11-04', preferredStartTime: '14:00', items: [{ title: '整理发票', sourceIds: ['seed_invoice'], notes: '' }] });
    expect((await f.request(update)).ok).toBe(true);
    f.restart();
    expect((await f.request({ type: 'propose_schedule', contextRef: 'pending_schedule', preferredStartTime: '15:00', items: [] })).ok).toBe(true);
    for (const option of f.state.snapshot().pending_schedule!.options) expect(option.items[0].notes).toBe('');
    expect((await f.request({ type: 'confirm_schedule', confirmed: true })).ok).toBe(true);
    expect(f.created[0].notes).toBe('');
  });
  it('确认方案时itemChanges的空串清除旧备注', async () => {
    const f = singleDayNotesFixture();
    expect((await f.request({ type: 'propose_schedule', date: '2026-11-04', items: [{ target: { seedId: 'seed_invoice' } }] })).ok).toBe(true);
    const confirmation = scheduleToolAction('calendar.confirm_schedule', { confirmed: true, itemChanges: [{ itemNumber: 1, notes: '' }] });
    expect((await f.request(confirmation)).ok).toBe(true);
    expect(f.created).toHaveLength(1);
    expect(f.created[0].notes).toBe('');
  });
});
