// 待补草案的用时与移动回归：脚本化模型、内存日历，不访问真实服务。
import { describe, expect, it } from 'vitest';
import { createModelDecisionClient } from '../src/decision/model/client.js';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { resolveClarifyDraft } from '../src/contract/clarify-draft.js';
import { validateToolCall } from '../src/tool-contract/index.js';
import type { CalendarAdapter } from '../src/calendar/action-executor.js';
import type { EventDraft } from '../src/contract/index.js';

// 每次返回真实收到的起止字段，缺少结束时间不会被替身补成一小时。
function fixture() {
  let state = createShortTermStateStore(); const writes: EventDraft[] = [];
  const calendar: CalendarAdapter = {
    async listEvents() { return { ok: true, data: [] }; },
    async createEvent(event) { writes.push(structuredClone(event)); return { ok: true, data: { id: `event_${writes.length}`, title: event.title, start: `${event.date} ${event.startTime}`, ...(event.endTime ? { end: `${event.endDate || event.date} ${event.endTime}` } : {}) } }; },
    async updateEvent() { throw Error('本测试不修改日历'); }, async deleteEvent() { throw Error('本测试不删除日历'); },
  };
  let sequence = 0;
  return { get state() { return state; }, writes,
    reload() { state = createShortTermStateStore(structuredClone(state.snapshot())); },
    async turn(call: unknown, text: string) {
      const model = createModelDecisionClient({ model: 'fixture-only', transport: async () => ({ content: JSON.stringify(call) }) });
      return handleCalendarAgentRequest({ state, calendar, text, messageId: `duration_${++sequence}`, now: '2026-10-31T08:00:00+08:00', timezone: 'Asia/Shanghai', decisionClient: { decide: model.decide }, saveInteractionState: async () => {} });
    },
  };
}
// 只建立待补或等待确认草案，开始时间证据来自对应本轮原文。
function draftCall(draft: object, missing = ['startTime']) { return { toolName: 'assistant.clarify', arguments: { createDraft: draft, missing } }; }

describe('explicit duration survives incomplete meeting briefs', () => {
  it.each([{ duration: 30, start: '14:00', end: '14:30', endDate: '2026-11-02' }, { duration: 45, start: '15:00', end: '15:45', endDate: '2026-11-02' }, { duration: 90, start: '23:30', end: '01:00', endDate: '2026-11-03' }])('retains $duration minutes through reload and adding only the start', async item => {
    const f = fixture();
    await f.turn(draftCall({ title: '客户沟通', date: '2026-11-02', durationMinutes: item.duration, notes: '时刻待定' }), `下周一客户沟通，${item.duration}分钟，几点再定`);
    expect(f.writes).toHaveLength(0);
    expect(f.state.snapshot().conversation_context!.pending[0].draft.durationMinutes).toBe(item.duration);
    expect(f.state.snapshot().pending_clarification!.createDraft!.durationMinutes).toBe(item.duration);
    f.reload(); const id = f.state.snapshot().conversation_context!.pending[0].id;
    const result = await f.turn({ toolName: 'calendar.create_event', arguments: { continuationId: id, startTime: item.start, startTimeEvidence: item.start } }, `定${item.start}`);
    expect(result.ok).toBe(true);
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toMatchObject({ title: '客户沟通', date: '2026-11-02', startTime: item.start, endTime: item.end, endDate: item.endDate });
    expect(f.writes[0]).not.toHaveProperty('durationMinutes');
  });

  it('retains the known start and duration while only the missing date is supplied', async () => {
    const f = fixture();
    await f.turn(draftCall({ title: '客户沟通', startTime: '14:00', startTimeEvidence: '14:00', durationMinutes: 30 }, ['date']), '客户沟通14:00，半小时，日期再定');
    f.reload(); const id = f.state.snapshot().conversation_context!.pending[0].id;
    const result = await f.turn({ toolName: 'calendar.create_event', arguments: { continuationId: id, date: '2026-11-02' } }, '定在下周一');
    expect(result.ok).toBe(true);
    expect(f.writes[0]).toMatchObject({ date: '2026-11-02', startTime: '14:00', endTime: '14:30', endDate: '2026-11-02' });
  });

  it('moves a complete unconfirmed interval while retaining the confirmation gate', async () => {
    const f = fixture();
    await f.turn(draftCall({ title: '客户沟通', date: '2026-11-02', startTime: '14:00', endTime: '15:00', startTimeEvidence: '14:00' }, ['confirmed']), '下周一14:00到15:00客户沟通，先看看，等我确认');
    const id = f.state.snapshot().conversation_context!.pending[0].id;
    await f.turn({ toolName: 'assistant.clarify', arguments: { continuationId: id, missing: ['confirmed'], createDraft: { startTime: '16:00', startTimeEvidence: '16:00' } } }, '改16:00，还是先看，不要创建');
    expect(f.writes).toHaveLength(0);
    expect(f.state.snapshot().conversation_context!.pending[0]).toMatchObject({ id, missing: ['confirmed'], draft: { startTime: '16:00', endTime: '17:00', endDate: '2026-11-02' } });
    const result = await f.turn({ toolName: 'calendar.create_event', arguments: { continuationId: id } }, '确认创建');
    expect(result.ok).toBe(true);
    expect(f.writes[0]).toMatchObject({ startTime: '16:00', endTime: '17:00' });
  });

  it('shifts both dates of a cross-midnight interval when only its start date changes', async () => {
    const f = fixture();
    await f.turn(draftCall({ title: '夜间沟通', date: '2026-11-02', startTime: '23:30', startTimeEvidence: '23:30', endDate: '2026-11-03', endTime: '00:30' }, ['confirmed']), '下周一23:30到周二00:30夜间沟通，先看');
    const id = f.state.snapshot().conversation_context!.pending[0].id;
    const result = await f.turn({ toolName: 'calendar.create_event', arguments: { continuationId: id, date: '2026-11-05' } }, '改到11月5日并创建');
    expect(result.ok).toBe(true);
    expect(f.writes[0]).toMatchObject({ date: '2026-11-05', startTime: '23:30', endDate: '2026-11-06', endTime: '00:30' });
  });

  it('preserves duration in a combined create-and-clarify draft', async () => {
    const f = fixture();
    const result = await f.turn({ toolName: 'calendar.create_and_clarify', arguments: { events: [{ title: '早会', date: '2026-11-02', startTime: '09:00', startTimeEvidence: '09:00' }], clarification: { question: '客户沟通几点', missing: ['startTime'], createDraft: { title: '客户沟通', date: '2026-11-02', durationMinutes: 30 } } } }, '下周一09:00早会，客户沟通半小时，几点再定');
    expect(result.ok).toBe(true);
    expect(f.writes).toHaveLength(1);
    expect(f.state.snapshot().conversation_context!.pending[0].draft).toMatchObject({ title: '客户沟通', durationMinutes: 30 });
  });
});

describe('explicit replacement fields take priority over inherited endings', () => {
  it.each([
    { supplied: { startTime: '16:00', durationMinutes: 45 }, expected: { endTime: '16:45', durationMinutes: 45 } },
    { supplied: { startTime: '16:00', endTime: '16:20', durationMinutes: 45 }, expected: { endTime: '16:20', durationMinutes: 20 } },
    { supplied: { date: '2026-11-04' }, expected: { endDate: '2026-11-04', endTime: '15:00' } },
  ])('uses explicit replacements without keeping the old end: %j', ({ supplied, expected }) => {
    expect(resolveClarifyDraft({ title: '客户沟通', date: '2026-11-02', startTime: '14:00', endDate: '2026-11-02', endTime: '15:00' }, supplied)).toMatchObject(expected);
  });
  it.each([0, -30, 1.5, '30'])('rejects an invalid duration instead of using a default: %s', durationMinutes => {
    expect(validateToolCall(draftCall({ title: '客户沟通', date: '2026-11-02', durationMinutes }))).toMatchObject({ ok: false });
  });
});

it.each([{date:'2026-11-02',startTime:'14:00:30',durationMinutes:30,endDate:'2026-11-02',endTime:'14:30:30'},{date:'2026-11-02',startTime:'23:45:50',durationMinutes:30,endDate:'2026-11-03',endTime:'00:15:50'}])('计算结束时保留明确秒值：%j',({endDate,endTime,...draft})=>{expect(resolveClarifyDraft({},draft)).toMatchObject({endDate,endTime});});
