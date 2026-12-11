// 指代、专名与相对时间回归：仅使用脚本化模型和内存日历，真实动作仍走业务回读与校验。
import { describe, expect, it } from 'vitest';
import { createShortTermStateStore } from '../src/state/index.js';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { createModelDecisionClient } from '../src/decision/model/client.js';
import { resolveExecutableAction } from '../src/agent-api/update-flow.js';
import { recordBusinessResolution, readContextEventCandidates, markBusinessResolutionUncertain } from '../src/state/business-resolution.js';
import { validateToolCall } from '../src/tool-contract/index.js';
import type { CalendarAdapter } from '../src/calendar/action-executor.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';

const now = '2026-10-31T08:00:00+08:00';
// 历史讨论指向客户会面，最后写入的旧电话是另一个对象。
function fixture(currentStart = '15:00', currentEnd = '16:00') {
  const a = { id: 'old_phone', title: '旧电话', start: '2026-11-02 10:00', end: '2026-11-02 11:00' };
  const historical = { id: 'current_meeting', title: '和岚屿峰沟通', start: '2026-11-02 14:00', end: '2026-11-02 15:00' };
  const current = { ...historical, start: `2026-11-02 ${currentStart}`, end: `2026-11-02 ${currentEnd}` };
  const state = createShortTermStateStore({ last_event: { eventId: a.id, title: a.title, date: '2026-11-02', startTime: '10:00' }, conversation_context: { version: 1, turns: [{ id: 'view', text: '看看客户会面', actionType: 'list_events', status: 'complete', facts: [historical], activeEventIds: [historical.id] }], pending: [], partial: false, discussion: { historical: true, activeEventIds: [historical.id], range: { startDate: '2026-11-02', endDate: '2026-11-02' } } } });
  const events: FeishuCalendarEvent[] = [a, current], updates: Array<{ eventId: string; patch: any }> = [];
  let reads = 0, creates = 0;
  const calendar: CalendarAdapter = {
    async listEvents() { reads += 1; return { ok: true, data: events.map(event => ({ ...event })) }; },
    async updateEvent(input) {
      updates.push(structuredClone(input)); const event = events.find(event => event.id === input.eventId)!;
      if (input.patch.title) event.title = input.patch.title;
      if (input.patch.date && input.patch.startTime) event.start = `${input.patch.date} ${input.patch.startTime}`;
      if (input.patch.endTime) event.end = `${input.patch.endDate || input.patch.date} ${input.patch.endTime}`;
      return { ok: true, data: { ...event } };
    },
    async createEvent() { creates += 1; throw Error('本测试不能新建日程'); },
    async deleteEvent() { throw Error('本测试不能删除日程'); },
  };
  const ref = readContextEventCandidates(state.snapshot(), now)[0].ref;
  const turn = async (call: unknown, text: string, turnNow = now) => {
    const model = createModelDecisionClient({ model: 'scripted-only', transport: async () => ({ content: JSON.stringify(call) }) });
    return handleCalendarAgentRequest({ text, requestId: `ref_${reads}_${updates.length}`, state, calendar, now: turnNow, timezone: 'Asia/Shanghai', decisionClient: { decide: model.decide }, saveInteractionState: async () => {} });
  };
  return { state, events, calendar, updates, ref, turn, get reads() { return reads; }, get creates() { return creates; } };
}

describe('current event references and names', () => {
  it.each(['那个往后推迟半小时', '上一件会面推迟30分钟', '第一场客户会面晚半小时'])('uses the active candidate and rereads actual times: %s', async text => {
    const f = fixture();
    const result = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment: { kind: 'shift', minutes: 30 } } }, text);
    expect(result.ok).toBe(true); expect(f.reads).toBeGreaterThan(0); expect(f.creates).toBe(0);
    expect(f.updates).toHaveLength(1);
    expect(f.updates[0]).toMatchObject({ eventId: 'current_meeting', patch: { date: '2026-11-02', startTime: '15:30', endDate: '2026-11-02', endTime: '16:30' } });
  });

  it('resolves a discussion-only title and rereads it before the relative change', async () => {
    const f = fixture();
    const result = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'event_query', title: '岚屿峰' }, adjustment: { kind: 'shift', minutes: 30 } } }, '刚才讨论的岚屿峰那场推迟半小时');
    expect(result.ok).toBe(true);
    expect(f.updates[0]).toMatchObject({ eventId: 'current_meeting', patch: { startTime: '15:30', endTime: '16:30' } });
    expect(f.creates).toBe(0);
  });

  it.each([['岚宇峰', '岚屿峰'], ['陈悦', '陈越'], ['星舟科技', '星洲科技']])('offers a similar name as a choice without executing: %s / %s', async (requested, actual) => {
    const f = fixture(); f.events[1].title = `和${actual}沟通`;
    const result = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'event_query', date: '2026-11-02', timeWindow: 'afternoon', title: `和${requested}沟通` }, patch: { startTime: '16:00' } } }, `把下周一下午和${requested}沟通改16:00`);
    expect(result.reply).toContain('名称一致'); expect(result.reply).toContain(actual);
    expect(f.updates).toHaveLength(0); expect(f.creates).toBe(0);
    expect(f.state.snapshot().pending_resolution?.reason).toBe('name_mismatch');
  });

  it('lists concrete choices for several exact matches instead of selecting the last event', async () => {
    const f = fixture(); f.events.push({ id: 'another', title: '另一场岚屿峰沟通', start: '2026-11-02 17:00', end: '2026-11-02 18:00' });
    const result = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'event_query', date: '2026-11-02', title: '岚屿峰沟通' }, adjustment: { kind: 'shift', minutes: 30 } } }, '那天岚屿峰沟通往后推迟半小时');
    expect(result.reply).toContain('哪一场'); expect(result.reply).toContain('15:00'); expect(result.reply).toContain('17:00');
    expect(f.state.snapshot().pending_resolution?.candidateRefs).toHaveLength(2);
    expect(f.updates).toHaveLength(0);
  });

  it('does not open context references for deletion or composite update/create tools', () => {
    const f = fixture(), target = { kind: 'context_event', ref: f.ref };
    expect(validateToolCall({ toolName: 'calendar.delete_event', arguments: { target } }).ok).toBe(false);
    expect(validateToolCall({ toolName: 'calendar.update_and_create_events', arguments: { updates: [{ target, patch: { title: '变更' } }], events: [{ title: '新事项', date: '2026-11-02', startTime: '09:00', startTimeEvidence: '09:00' }] } }, { sourceText: '09:00' }).ok).toBe(false);
  });
});

describe('closed time-adjustment questions', () => {
  it('asks shift or extend without promoting a legacy complete creation draft', async () => {
    const f = fixture();
    f.state.update({ pending_clarification: { question: '先看看', missing: ['confirmed'], createDraft: { title: '旧新建草稿', date: '2026-11-03', startTime: '09:00', endTime: '10:00' } } });
    const result = await f.turn({ toolName: 'assistant.clarify', arguments: { missing: ['timeAdjustment'], resolution: { kind: 'time_adjustment', candidateRefs: [f.ref], minutes: 30 } } }, '那个往后半小时');
    expect(result.reply).toContain('整场推迟30分钟'); expect(result.reply).toContain('延长30分钟'); expect(result.reply).toContain('岚屿峰');
    expect(f.state.snapshot().pending_resolution?.kind).toBe('time_adjustment');
    expect(f.updates).toHaveLength(0); expect(f.creates).toBe(0);
    expect(f.state.snapshot().pending_clarification).toBeUndefined();
  });

  it('extends only the live end time after the ambiguity is answered', async () => {
    const f = fixture();
    recordBusinessResolution({ state: f.state, resolution: { kind: 'time_adjustment', candidateRefs: [f.ref], minutes: 30 }, now });
    const result = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment: { kind: 'extend', minutes: 30 } } }, '延长半小时');
    expect(result.ok).toBe(true);
    expect(f.updates[0]).toMatchObject({ patch: { startTime: '15:00', endTime: '16:30' } });
  });

  it('keeps cross-midnight relative changes in the correct dates', async () => {
    const f = fixture('23:30', '23:50');
    const result = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment: { kind: 'extend', minutes: 30 } } }, '那场延长半小时');
    expect(result.ok).toBe(true);
    expect(f.updates[0]).toMatchObject({ patch: { date: '2026-11-02', startTime: '23:30', endDate: '2026-11-03', endTime: '00:20' } });
  });

  it('rejects expired or invented choices and keeps an ordinary readonly query from renewing them', async () => {
    const f = fixture();
    recordBusinessResolution({ state: f.state, resolution: { kind: 'target', candidateRefs: [f.ref] }, now });
    await f.turn({ toolName: 'calendar.list_events', arguments: { date: '2026-11-02' } }, '先看看那天安排');
    const expiry = f.state.snapshot().pending_resolution!.expiresAt;
    expect(expiry).toBe(Date.parse(now) + 86400000);
    const result = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment: { kind: 'shift', minutes: 30 } } }, '第一场推迟半小时', '2026-11-02T08:00:00+08:00');
    expect(result.ok).toBe(false); expect(f.updates).toHaveLength(0);
    const invented = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: 'event-ref:' + 'f'.repeat(24) }, adjustment: { kind: 'shift', minutes: 30 } } }, '那个推迟半小时');
    expect(invented.ok).toBe(false); expect(f.updates).toHaveLength(0);
  });

  it('marks an actual thrown update as uncertain and does not add the shift again', async () => {
    const f = fixture(); let attempts = 0;
    f.calendar.updateEvent = async () => { attempts += 1; throw Error('内存日历返回不明确结果'); };
    const call = { toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment: { kind: 'shift', minutes: 30 } } };
    const first = await f.turn(call, '那场推迟半小时');
    expect(first.ok).toBe(false); expect(f.state.snapshot().pending_resolution?.status).toBe('uncertain');
    const second = await f.turn(call, '再试一次');
    expect(second.ok).toBe(false); expect(attempts).toBe(1);
  });

  it('blocks a relative retry by id or title after an uncertain write result', async () => {
    const f = fixture(); const candidate = readContextEventCandidates(f.state.snapshot(), now)[0];
    markBusinessResolutionUncertain({ state: f.state, candidate, now });
    const direct = await f.turn({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment: { kind: 'shift', minutes: 30 } } }, '再推迟半小时');
    expect(direct.ok).toBe(false);
    const queried = await resolveExecutableAction({ type: 'update_event', target: { kind: 'event_query', date: '2026-11-02', title: '岚屿峰沟通' }, patch: {}, adjustment: { kind: 'shift', minutes: 30 } }, f.state, f.calendar, now);
    expect(queried.ok).toBe(false); expect(!queried.ok && queried.message).toContain('核对');
    expect(f.updates).toHaveLength(0);
  });

  it('keeps an uncertain group when a different selection question is requested', () => {
    const f = fixture(); const candidates = readContextEventCandidates(f.state.snapshot(), now);
    markBusinessResolutionUncertain({ state: f.state, candidate: candidates[0], now });
    const result = recordBusinessResolution({ state: f.state, resolution: { kind: 'target', candidateRefs: [candidates[1].ref] }, now });
    expect(result.ok).toBe(false);
    expect(f.state.snapshot().pending_resolution).toMatchObject({ status: 'uncertain', candidateRefs: [f.ref] });
  });

  it("keeps an uncertain adjustment when another event is successfully changed", async () => {
    const f = fixture(); const candidate = readContextEventCandidates(f.state.snapshot(), now)[0];
    markBusinessResolutionUncertain({ state: f.state, candidate, now });
    const result = await f.turn({ toolName: "calendar.update_event", arguments: { target: { kind: "event_query", date: "2026-11-02", title: "旧电话" }, patch: { title: "旧电话复盘" } } }, "把旧电话标题改成旧电话复盘");
    expect(result.ok).toBe(true);
    expect(f.state.snapshot().pending_resolution).toMatchObject({ status: "uncertain", candidateRefs: [f.ref] });
    expect(f.updates[0].eventId).toBe("old_phone");
  });

  it.each([{ kind: 'extend', minutes: -30 }, { kind: 'shift', minutes: 0 }, { kind: 'shift', minutes: 30, command: '任意管理操作' }])('rejects unsupported relative payloads: %j', adjustment => {
    const f = fixture();
    expect(validateToolCall({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment } }).ok).toBe(false);
  });

  it('rejects mixing a resolution with a creation draft or absolute time with a relative adjustment', () => {
    const f = fixture();
    expect(validateToolCall({ toolName: 'assistant.clarify', arguments: { missing: ['target'], resolution: { kind: 'target', candidateRefs: [f.ref] }, createDraft: { title: '不能自动创建' } } }).ok).toBe(false);
    expect(validateToolCall({ toolName: 'calendar.update_event', arguments: { target: { kind: 'context_event', ref: f.ref }, adjustment: { kind: 'shift', minutes: 30 }, patch: { startTime: '16:00' } } }).ok).toBe(false);
  });
});
