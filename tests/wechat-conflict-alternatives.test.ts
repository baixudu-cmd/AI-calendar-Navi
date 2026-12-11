// 用合成日历验证冲突备选、引用绑定和写前回读。
import { describe, expect, it, vi } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { bindConfirmationCall, confirmationContext } from '../src/state/confirmation-context.js';
import { validateToolCall } from '../src/tool-contract/index.js';
import { createMemoryWechatReminderStore } from '../src/wechat-reminder/index.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';
import type { CalendarAction, EventDraft } from '../src/contract/index.js';
import type { ConfirmedBusinessMemory, ConfirmedMemoryStore } from '../src/confirmed-memory/index.js';

const now = '2026-12-11T10:00:00+08:00';
const date = '2026-12-11';
const event: EventDraft = {
  title: '和顾遥对样', date, startTime: '14:30', endTime: '15:30', location: '材料室',
  notes: '带样本', reminderMinutes: 20,
};

// 合成连接仅保存内存数据，明确暴露完整度和写入次数。
function fixture(memory?: ConfirmedBusinessMemory) {
  let complete = true;
  const state = createShortTermStateStore();
  const events: FeishuCalendarEvent[] = [
    { id: 'in-person', title: '样品例会', start: date + ' 14:30', end: date + ' 15:15', location: '二楼会议室' },
    { id: 'online', title: '电话同步', start: date + ' 16:30', end: date + ' 17:00', location: '腾讯会议' },
  ];
  const calendar = {
    listEvents: vi.fn(async () => ({ ok: true as const, data: [...events], complete })),
    createEvent: vi.fn(async (draft: EventDraft) => {
      const actual = { id: 'new-event', title: draft.title, start: draft.date + ' ' + draft.startTime,
        end: draft.date + ' ' + draft.endTime, location: draft.location, notes: draft.notes };
      events.push(actual);
      return { ok: true as const, data: actual };
    }),
    async updateEvent() { throw Error('不修改已有日程'); },
    async deleteEvent() { throw Error('不删除已有日程'); },
  };
  const reminders = createMemoryWechatReminderStore();
  const confirmedMemoryStore: ConfirmedMemoryStore | undefined = memory && {
    load: async () => ({ version: 1, updatedAt: now, entries: [{
      id: 'slot-preference', status: 'active', memory, confirmedAt: now, revision: 1,
    }] }),
    commit: async () => { throw Error('不改已确认习惯'); },
  };
  const send = (messageId: string, text: string, action: CalendarAction) => handleCalendarAgentRequest({
    now, timezone: 'Asia/Shanghai', presentation: 'wechat', text, messageId, state, calendar,
    decisionClient: { decide: async () => action }, wechatReminderStore: reminders, confirmedMemoryStore,
  });
  const propose = () => send('ask', '今天14:30和顾遥对样，在材料室，提前20分钟提醒。', { type: 'create_event', event });
  const ref = () => confirmationContext(state.snapshot(), now).find(item => item.kind === 'conflict')?.ref;
  const confirm = (text: string, optionNumber?: 1 | 2, confirmationRef = ref(), id = 'yes') =>
    send(id, text, { type: 'confirm_create', confirmed: true, optionNumber, confirmationRef });
  return { state, calendar, events, propose, confirm, ref, reminders, incomplete() { complete = false; } };
}

describe('微信冲突候选接续确认', () => {
  it.each([
    ['选第一个', 1, '15:30', '16:30'],
    ['改到 17:00', 2, '17:00', '18:00'],
    ['改到15:30–16:30这段', 1, '15:30', '16:30'],
    ['照原时间加', undefined, '14:30', '15:30'],
  ] as const)('原忙闲回执候选可用「%s」直接写入', async (source, option, start, end) => {
    const f = fixture();
    expect(await f.propose()).toMatchObject({ ok: true, actionType: 'create_conflict',
      reply: expect.stringContaining('1. 15:30–16:30\n2. 17:00–18:00'),
    });
    expect(f.calendar.listEvents).toHaveBeenCalledTimes(1);
    expect(f.calendar.createEvent).not.toHaveBeenCalled();
    expect(f.state.snapshot().pending_conflict?.alternatives).toHaveLength(2);
    expect(await f.confirm(source, option)).toMatchObject({ ok: true, actionType: 'create_event', calendarChanged: true });
    expect(f.calendar.listEvents).toHaveBeenCalledTimes(2);
    expect(f.calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(f.calendar.createEvent).toHaveBeenCalledWith(expect.objectContaining({ ...event, startTime: start, endTime: end }));
    expect(f.state.snapshot().pending_conflict).toBeUndefined();
    expect(await f.reminders.list()).toMatchObject([{ eventId: 'new-event', leadMinutes: 20 }]);
    await f.confirm(source, option);
    expect(f.calendar.createEvent).toHaveBeenCalledTimes(1);
  });

  it('只给容得下完整时长的空档并沿用已确认偏好', async () => {
    const f = fixture({ kind: 'time_window', scope: 'meetings', window: 'morning', mode: 'prefer', subject: '顾遥' });
    expect((await f.propose()).reply).toContain('1. 11:00–12:00\n2. 15:30–16:30');
    expect(f.state.snapshot().pending_conflict?.alternatives).toHaveLength(2);
    expect(f.calendar.createEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['请看看明天日程', 1],
    ['选第一个', 2],
    ['改到 15:30', undefined],
    ['选第一个可以吗？', 1],
    ['如果选第一个', 1],
    ['选15:30或16:30', 1],
  ] as const)('模型错误选择时用原话保护待确认草案「%s」', async (source, option) => {
    const f = fixture();
    await f.propose();
    expect(await f.confirm(source, option)).toMatchObject({ ok: false, actionType: 'create_conflict' });
    expect(f.state.snapshot().pending_conflict).toBeDefined();
    expect(f.calendar.createEvent).not.toHaveBeenCalled();
  });

  it('旧引用、缺引用和未展示的时间不能提交', async () => {
    const f = fixture();
    await f.propose();
    const request = { toolName: 'calendar.confirm_create', arguments: { confirmed: true, optionNumber: 1 } };
    expect(() => bindConfirmationCall(request, f.state.snapshot(), now)).toThrow('当前冲突预览');
    expect(validateToolCall({ ...request, arguments: { ...request.arguments, startTime: '15:30' } }).ok).toBe(false);
    expect(validateToolCall({ ...request, arguments: { ...request.arguments, optionNumber: 3 } }).ok).toBe(false);
    expect(await f.confirm('选第一个', 1, 'confirm:' + '0'.repeat(24))).toMatchObject({ ok: false });
    expect(await f.confirm('换到15:45', 1, f.ref(), 'different-time')).toMatchObject({ ok: false });
    expect(f.calendar.createEvent).not.toHaveBeenCalled();
  });

  it('备选在确认前被占用时重新建议，不走允许原冲突的通道', async () => {
    const f = fixture();
    await f.propose();
    const old = f.ref();
    f.events.push({ id: 'new-busy', title: '临时取样', start: date + ' 15:40', end: date + ' 16:00' });
    expect(await f.confirm('选第一个', 1)).toMatchObject({ ok: false, reply: expect.stringContaining('我先没加') });
    expect(f.ref()).not.toBe(old);
    expect(f.calendar.createEvent).not.toHaveBeenCalled();
  });

  it('确认原时间时发现新冲突，要重新预览后再确认', async () => {
    const f = fixture();
    await f.propose();
    f.events.push({ id: 'new-busy', title: '临时取样', start: date + ' 14:45', end: date + ' 15:15' });
    expect(await f.confirm('照原时间加')).toMatchObject({ ok: false, reply: expect.stringContaining('临时取样') });
    expect(f.calendar.createEvent).not.toHaveBeenCalled();
  });

  it('写前没读全日历时，两个确认路径都保留原草案', async () => {
    const f = fixture();
    await f.propose();
    f.incomplete();
    expect(await f.confirm('选第一个', 1)).toMatchObject({ ok: false });
    expect(await f.confirm('照原时间加', undefined, f.ref(), 'original')).toMatchObject({ ok: false });
    expect(f.state.snapshot().pending_conflict?.alternatives).toHaveLength(2);
    expect(f.calendar.createEvent).not.toHaveBeenCalled();
  });
});
