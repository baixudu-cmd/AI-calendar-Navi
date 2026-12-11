// 模拟日历验证先查空档、再确认写入，覆盖冲突和用户另给钟点的情形。
import { describe, expect, it, vi } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { calendarFreeWindows } from '../src/scheduler/free-windows.js';
import type { ConfirmedBusinessMemory, ConfirmedMemoryStore } from '../src/confirmed-memory/index.js';
import type { CalendarAction, EventDraft } from '../src/contract/index.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';

const now = '2026-12-11T10:00:00+08:00';
const date = '2026-12-12';

// 使用内存日历模拟供应商的真实创建成功字段。
function fixture(memory?: ConfirmedBusinessMemory) {
  const events: FeishuCalendarEvent[] = [
    { id: 'first', title: '出品核对', start: date + ' 12:00', end: date + ' 15:00' },
    { id: 'second', title: '取样', start: date + ' 16:30', end: date + ' 18:00' },
  ];
  const calendar = {
    listEvents: vi.fn(async () => ({ ok: true as const, data: [...events], complete: true })),
    createEvent: vi.fn(async (draft: EventDraft) => {
      const event = { id: 'new-event', title: draft.title, start: draft.date + ' ' + draft.startTime,
        end: (draft.endDate || draft.date) + ' ' + draft.endTime, location: draft.location, notes: draft.notes };
      events.push(event);
      return { ok: true as const, data: event };
    }),
    updateEvent: async () => { throw Error('不修改已有日程'); },
    deleteEvent: async () => { throw Error('不删除已有日程'); },
  };
  const decision = vi.fn<() => Promise<CalendarAction>>().mockResolvedValueOnce({
    type: 'clarify', question: '这场几点开始？', missing: ['startTime'],
    createDraft: { title: '和林珂确认样品', date, preferredWindow: 'afternoon', durationMinutes: 45, location: '材料室', notes: '带上比对表' },
  }).mockResolvedValue({ type: 'confirm_schedule', confirmed: true });
  const state = createShortTermStateStore();
  const confirmedMemoryStore: ConfirmedMemoryStore | undefined = memory && {
    load: async () => ({ version: 1, updatedAt: now, entries: [{ id: 'habit-midday', memory, status: 'active', confirmedAt: now, revision: 1 }] }),
    commit: async () => { throw Error('不写入确认记忆'); },
  };
  const send = (messageId: string, text: string) => handleCalendarAgentRequest({
    now, timezone: 'Asia/Shanghai', presentation: 'wechat', state, calendar, text, messageId, decisionClient: { decide: decision },
    confirmedMemoryStore,
  });
  return { state, events, calendar, decision, send };
}

describe('微信追问直接附可用时间', () => {
  it('先只读日历，再用“行”确认并保留原地点、备注、时长', async () => {
    const { state, calendar, send } = fixture();
    const draft = await send('one', '明天下午和林珂确认样品，45分钟，在材料室，带上比对表');
    expect(draft).toMatchObject({ ok: true, actionType: 'clarify', reply: '明天下午 15:00–16:30 空着，就定 15:00 吗？' });
    expect(calendar.listEvents).toHaveBeenCalledWith({ date });
    expect(calendar.createEvent).not.toHaveBeenCalled();
    expect(state.snapshot().pending_schedule?.suggestedForClarification).toBe('ctx:one');
    const confirmed = await send('two', '行');
    expect(confirmed).toMatchObject({ ok: true, calendarChanged: true });
    expect(calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(calendar.createEvent).toHaveBeenCalledWith(expect.objectContaining({
      title: '和林珂确认样品', date, startTime: '15:00', endTime: '15:45', location: '材料室', notes: '带上比对表',
    }));
    expect(state.snapshot().pending_schedule).toBeUndefined();
    expect(state.snapshot().pending_clarification).toBeUndefined();
    expect(state.snapshot().conversation_context?.pending).toEqual([]);
  });

  it('确认前时段被占用时保留原日历', async () => {
    const { calendar, events, send } = fixture();
    await send('one', '明天下午和林珂确认样品，45分钟');
    events.push({ id: 'new-busy', title: '临时出货', start: date + ' 15:10', end: date + ' 15:25' });
    const reply = await send('two', '行');
    expect(reply).toMatchObject({ ok: false, actionType: 'confirm_schedule' });
    expect(reply.reply).toContain('刚多了一项安排');
    expect(calendar.createEvent).not.toHaveBeenCalled();
  });

  it('泛指下午时从 13:30 开始建议', async () => {
    const { calendar, send } = fixture();
    calendar.listEvents.mockResolvedValueOnce({ ok: true, data: [], complete: true });
    const result = await send('one', '明天下午跟林珂聊聊样品');
    expect(result.reply).toBe('明天下午 13:30–18:00 空着，就定 13:30 吗？');
    expect(calendar.createEvent).not.toHaveBeenCalled();
  });

  it('对应联系人的已确认午间时间可以提前建议', async () => {
    const { calendar, send } = fixture({ kind: 'time_boundary', scope: 'meetings', subject: '林珂', earliestStart: '12:30', latestEnd: '13:30' });
    calendar.listEvents.mockResolvedValueOnce({ ok: true, data: [], complete: true });
    const result = await send('one', '明天下午跟林珂聊聊样品');
    expect(result.reply).toBe('明天下午 12:30–13:30 空着，就定 12:30 吗？');
    expect(calendar.createEvent).not.toHaveBeenCalled();
  });

  it('带另一个钟点或问句的消息不能误确认原建议', async () => {
    const { calendar, send } = fixture();
    await send('one', '明天下午和林珂确认样品，45分钟');
    const revised = await send('two', '三点二十吧，在材料室');
    expect(revised.ok).toBe(false);
    const question = await send('three', '这个时候可以吗？');
    expect(question.ok).toBe(false);
    expect(calendar.createEvent).not.toHaveBeenCalled();
  });

  it('有日历读不全时照常追问钟点', async () => {
    const { state, calendar, send } = fixture();
    calendar.listEvents.mockResolvedValueOnce({ ok: true, data: [], complete: false });
    const result = await send('one', '明天下午和林珂确认样品');
    expect(result.reply).toMatch(/几点|开始时间/);
    expect(result.reply).not.toContain('空着');
    expect(state.snapshot().pending_schedule).toBeUndefined();
  });
});

describe('共用的空档计算', () => {
  it('保留线下缓冲，正确扣除跨日占用，忽略明确空闲的事件', () => {
    const range = { date, startTime: '09:00', endTime: '16:00', travelBufferMinutes: 15 };
    const events = [
      { id: 'cross', title: '跨夜', start: '2026-12-11 22:00', end: date + ' 09:15' },
      { id: 'office', title: '面谈', location: '资料中心', start: date + ' 10:30', end: date + ' 11:00' },
      { id: 'online', title: '线上会', location: '腾讯会议 183 259 889', start: date + ' 13:00', end: date + ' 14:00' },
      { id: 'free', title: '说明', busy: false, start: date + ' 15:00' },
    ];
    expect(calendarFreeWindows(events, range)).toEqual([
      { startTime: '09:15', endTime: '10:15', durationMinutes: 60 },
      { startTime: '11:15', endTime: '13:00', durationMinutes: 105 },
      { startTime: '14:00', endTime: '16:00', durationMinutes: 120 },
    ]);
    expect(calendarFreeWindows([{ id: 'bad', title: '结束不明', start: date + ' 10:00' }], range)).toBeUndefined();
    expect(calendarFreeWindows([{ id: 'day', title: '全天占用', start: date }], range)).toEqual([]);
  });
});
