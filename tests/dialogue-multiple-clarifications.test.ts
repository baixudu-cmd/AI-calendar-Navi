// 多事项追问回归：模型、日历和持久化都使用内存替身，验证独立草案与逐项续接。
import { describe, expect, it } from 'vitest';
import { handleCalendarAgentRequest, type CalendarAgentRequest } from '../src/agent-api/index.js';
import { createModelDecisionClient } from '../src/decision/model/client.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { createMemorySeedLiteStore } from '../src/seed-lite/index.js';
import { validateToolCall } from '../src/tool-contract/index.js';
import { normalizeDecision } from '../src/contract/index.js';
import type { CalendarAdapter } from '../src/calendar/action-executor.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';

// 每个草案保留自己的日期，只追问缺少的开始时间。
function clarify(title: string, date: string) {
  return { toolName: 'assistant.clarify', arguments: { missing: ['startTime'], createDraft: { title, date } } };
}
// 组合输入仍经过真实工具合同和模型适配器，但不会访问模型服务。
function composed(...steps: unknown[]) { return { toolName: 'assistant.compose_turn', arguments: { steps } }; }
// 内存日历回读完整起止，写入次数可以直接核对。
function calendarFixture() {
  const events: FeishuCalendarEvent[] = [];
  const calendar: CalendarAdapter = {
    async createEvent(event) { const value = { id: `event_${events.length + 1}`, title: event.title, start: `${event.date} ${event.startTime}`, end: `${event.endDate || event.date} ${event.endTime || '10:00'}` }; events.push(value); return { ok: true, data: value }; },
    async listEvents(query) { return { ok: true, data: events.filter(event => query.date ? event.start.startsWith(query.date) : !query.range || event.start.slice(0, 10) >= query.range.startDate && event.start.slice(0, 10) <= query.range.endDate) }; },
    async updateEvent() { throw Error('本测试不修改日历'); },
    async deleteEvent() { throw Error('本测试不删除日历'); },
  };
  return { calendar, events };
}
// 每轮只注入决策接口，避免自然回复分支额外调用替身模型。
async function turn(state: ReturnType<typeof createShortTermStateStore>, calendar: CalendarAdapter, call: unknown, text: string, id: string, extra: Partial<CalendarAgentRequest> = {}) {
  const model = createModelDecisionClient({ model: 'fake-model', transport: async () => ({ content: JSON.stringify(call) }) });
  return handleCalendarAgentRequest({ state, calendar, text, requestId: id, messageId: id, now: '2026-10-31T08:00:00+08:00', timezone: 'Asia/Shanghai', saveInteractionState: async () => {}, decisionClient: { decide: model.decide }, ...extra });
}

describe('multiple independent trailing clarification drafts', () => {
  it('keeps two time-missing events on the same date with different stable ids', async () => {
    const state = createShortTermStateStore(), { calendar, events } = calendarFixture();
    const text = '下周一上午约谈甲，下周一下午约谈乙';
    const result = await turn(state, calendar, composed(clarify('约谈甲', '2026-11-02'), clarify('约谈乙', '2026-11-02')), text, 'multi_same_day');
    expect(result.ok).toBe(true);
    const pending = state.snapshot().conversation_context!.pending;
    expect(pending.map(item => item.draft)).toEqual([{ title: '约谈甲', date: '2026-11-02' }, { title: '约谈乙', date: '2026-11-02' }]);
    expect(pending.map(item => item.id)).toEqual(['ctx:multi_same_day:1', 'ctx:multi_same_day:2']);
    expect(pending.every(item => item.sourceText === text && item.missing.join() === 'startTime')).toBe(true);
    expect(events).toEqual([]);
    // 同一消息的防重放不会新建重复草稿。
    await turn(state, calendar, composed(clarify('约谈甲', '2026-11-02'), clarify('约谈乙', '2026-11-02')), text, 'multi_same_day');
    expect(state.snapshot().conversation_context!.pending.map(item => item.id)).toEqual(pending.map(item => item.id));
  });

  it('creates the explicit event once and preserves both later incomplete events', async () => {
    const state = createShortTermStateStore(), { calendar, events } = calendarFixture();
    const result = await turn(state, calendar, composed({ toolName: 'calendar.create_event', arguments: { title: '早会', date: '2026-11-02', startTime: '09:00', startTimeEvidence: '09:00' } }, clarify('客户会面', '2026-11-02'), clarify('项目讨论', '2026-11-03')), '下周一09:00早会，周一客户会面，周二项目讨论', 'multi_with_create');
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: '早会', start: '2026-11-02 09:00' });
    expect(state.snapshot().conversation_context!.pending.map(item => [item.id, item.draft.title, item.draft.date])).toEqual([['ctx:multi_with_create:2', '客户会面', '2026-11-02'], ['ctx:multi_with_create:3', '项目讨论', '2026-11-03']]);
  });

  it('continues equal titles on different dates independently and retains the other source text', async () => {
    const state = createShortTermStateStore(), { calendar, events } = calendarFixture();
    const text = '下周一客户会面，下周二也有客户会面';
    await turn(state, calendar, composed(clarify('客户会面', '2026-11-02'), clarify('客户会面', '2026-11-03')), text, 'different_dates');
    const [monday, tuesday] = state.snapshot().conversation_context!.pending;
    await turn(state, calendar, { toolName: 'calendar.create_event', arguments: { continuationId: tuesday.id, startTime: '15:00', startTimeEvidence: '15:00' } }, '周二那场15:00', 'complete_tuesday');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: '客户会面', start: '2026-11-03 15:00' });
    expect(state.snapshot().conversation_context!.pending).toMatchObject([{ id: monday.id, draft: { title: '客户会面', date: '2026-11-02' }, sourceText: text }]);
    await turn(state, calendar, { toolName: 'assistant.clarify', arguments: { continuationId: monday.id, missing: ['startTime'], createDraft: { location: '一号会议室' } } }, '周一那场在一号会议室，时间待定', 'continue_monday');
    const remaining = state.snapshot().conversation_context!.pending;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ id: monday.id, sourceText: text, draft: { title: '客户会面', date: '2026-11-02', location: '一号会议室' } });
    expect(remaining[0].draft.startTime).toBeUndefined();
  });

  it('uses each actual repair result instead of the final shared pending snapshot', async () => {
    const state = createShortTermStateStore(), { calendar } = calendarFixture();
    const repairer: CalendarAgentRequest['clarifyEventDraftRepairer'] = async input => input.clarify.missing.includes('title') ? { ok: false, message: '修复后的甲几点开始？', missing: ['startTime'], createDraft: { title: '修复后的甲', date: '2026-11-04' } } : { ok: false, message: '乙几点开始？', missing: ['startTime'], createDraft: { title: '事项乙', date: '2026-11-03' } };
    await turn(state, calendar, composed({ toolName: 'assistant.clarify', arguments: { missing: ['title', 'startTime'], createDraft: { date: '2026-11-02' } } }, clarify('事项乙', '2026-11-03')), '周一原事项甲，周二事项乙', 'actual_repairs', { clarifyEventDraftRepairer: repairer });
    expect(state.snapshot().conversation_context!.pending.map(item => item.draft)).toEqual([{ title: '修复后的甲', date: '2026-11-04' }, { title: '事项乙', date: '2026-11-03' }]);
  });

  it('does not register an earlier clarify that actually became a successful creation', async () => {
    const state = createShortTermStateStore(), { calendar, events } = calendarFixture();
    const first = { toolName: 'assistant.clarify', arguments: { missing: ['title'], createDraft: { date: '2026-11-02', startTime: '09:00', startTimeEvidence: '09:00' } } };
    const result = await turn(state, calendar, composed(first, clarify('客户会面', '2026-11-03')), '周一09:00早会，周二客户会面时间待定', 'clarify_to_create', { clarifyEventDraftRepairer: async input => input.clarify.missing.includes('title') ? { ok: true, draft: { title: '早会', date: '2026-11-02', startTime: '09:00' } } : { ok: false, message: '客户会面几点开始？', missing: ['startTime'], createDraft: { title: '客户会面', date: '2026-11-03' } } });
    expect(result.ok).toBe(true);
    expect(events).toHaveLength(1);
    expect(state.snapshot().conversation_context!.pending).toHaveLength(1);
    expect(state.snapshot().conversation_context!.pending[0].draft.title).toBe('客户会面');
  });

  it('does not register an explicit todo as an unresolved calendar draft', async () => {
    const state = createShortTermStateStore(), { calendar } = calendarFixture(), seedStore = createMemorySeedLiteStore();
    const result = await turn(state, calendar, composed({ toolName: 'assistant.remember_todo', arguments: { title: '整理材料',autoSchedule:false } }, clarify('客户会面', '2026-11-03')), '整理材料先记着，周二客户会面时间待定', 'clarify_to_todo', { seedStore });
    expect(result.ok).toBe(true);
    expect((await seedStore.list()).map(item => item.title)).toEqual(['整理材料']);
    expect(state.snapshot().conversation_context!.pending.map(item => item.draft.title)).toEqual(['客户会面']);
  });

  it.each([2, 3])('restores previously saved independent drafts when saving step %s fails', async count => {
    const state = createShortTermStateStore(), { calendar } = calendarFixture(); let saves = 0;
    let saved = state.snapshot();
    const steps = Array.from({ length: count }, (_, index) => clarify(`约谈${index + 1}`, `2026-11-0${index + 2}`));
    const result = await turn(state, calendar, composed(...steps), '下周几场约谈分别等待时间', 'partial_clarifications', { saveInteractionState: async () => {
      if (++saves === count + 1) throw Error('内存替身无法保存最后一步');
      saved = structuredClone(state.snapshot());
    } });
    expect(result.ok).toBe(false);
    const restored = createShortTermStateStore(saved).snapshot().conversation_context!;
    expect(restored.pending.map(item => [item.id, item.draft.title, item.draft.date])).toEqual(Array.from({ length: count - 1 }, (_, index) => [`ctx:partial_clarifications:${index + 1}`, `约谈${index + 1}`, `2026-11-0${index + 2}`]));
    expect(restored.turns).toEqual([]);
    expect(state.snapshot().conversation_context!.pending).toHaveLength(count);
  });
});

describe('trailing clarification group boundaries', () => {
  it.each(['calendar.list_events', 'calendar.create_event', 'assistant.remember_todo'])('rejects an explicit operation after a clarification: %s', toolName => {
    const args = toolName === 'calendar.list_events' ? { date: '2026-11-02' } : toolName === 'calendar.create_event' ? { title: '早会', date: '2026-11-02', startTime: '09:00', startTimeEvidence: '09:00' } : { title: '整理材料', autoSchedule: false };
    expect(validateToolCall(composed(clarify('约谈甲', '2026-11-02'), { toolName, arguments: args }), { sourceText: '周一09:00早会' }).ok).toBe(false);
    const action = toolName === 'calendar.list_events' ? { type: 'list_events', date: '2026-11-02' } : toolName === 'calendar.create_event' ? { type: 'create_event', event: args } : { type: 'remember_todo', title: '整理材料', autoSchedule: false };
    expect(normalizeDecision({ type: 'compose_turn', actions: [{ type: 'clarify', question: '几点', missing: ['startTime'], createDraft: { title: '约谈甲', date: '2026-11-02' } }, action] }).ok).toBe(false);
  });

  it('keeps the four-step bound for a group of pure clarifications', () => {
    const steps = Array.from({ length: 5 }, (_, index) => clarify(`事项${index}`, '2026-11-02'));
    expect(validateToolCall(composed(...steps.slice(0, 4))).ok).toBe(true);
    expect(validateToolCall(composed(...steps)).ok).toBe(false);
  });

  it('keeps the combined five-event creation limit before the clarification group', () => {
    const events = Array.from({ length: 3 }, (_, index) => ({ title: `事项${index}`, date: '2026-11-02', startTime: '09:00', startTimeEvidence: '09:00' }));
    const second = events.map((item, index) => ({ ...item, title: `其他${index}` }));
    expect(validateToolCall(composed({ toolName: 'calendar.create_events', arguments: { events } }, { toolName: 'calendar.create_events', arguments: { events: second } }, clarify('约谈甲', '2026-11-02'), clarify('约谈乙', '2026-11-03')), { sourceText: '周一09:00' }).ok).toBe(false);
  });
});
