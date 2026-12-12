// 只用内存里的合成日历，核对微信写入回执、当日查询和早晚报的赶路提醒。
import { describe, expect, it } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { executeDailyBriefing } from '../src/briefing/index.js';
import type { CalendarAdapter } from '../src/calendar/action-executor.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';
import type { CalendarAction } from '../src/contract/index.js';
import { findAgendaWarnings, formatAgendaWarning, formatWriteTravelWarnings } from '../src/reply/event-format.js';
import { createShortTermStateStore } from '../src/state/index.js';

const today = '2027-05-12', date = '2027-05-13';
const now = today + 'T08:00:00+08:00';
const first = { id: 'a', title: '拜访', start: date + ' 14:00', end: date + ' 15:00', location: '东馆' };
const second = { id: 'b', title: '复盘', start: date + ' 15:20', end: date + ' 16:00', location: '西馆' };
const message = '“拜访”和“复盘”在不同地点，中间只隔 20 分钟，赶路可能偏紧。';

// 每次用独立会话和日历副本，保留服务端的查询、冲突检查和写入回执验证。
function fixture(initial: FeishuCalendarEvent[]) {
  const events = structuredClone(initial);
  const calendar: CalendarAdapter = {
    async listEvents(query) {
      return { ok: true, complete: true, data: structuredClone(events.filter(event => !query.date || event.start.startsWith(query.date))) };
    },
    async createEvent(draft) {
      const event = { id: 'new', title: draft.title, location: draft.location,
        start: draft.date + ' ' + draft.startTime, end: draft.date + ' ' + draft.endTime };
      events.push(event);
      return { ok: true, data: structuredClone(event) };
    },
    async updateEvent({ eventId, patch }) {
      const event = events.find(item => item.id === eventId);
      if (!event) throw Error('无此测试日程');
      if (patch.startTime) event.start = (patch.date || date) + ' ' + patch.startTime;
      if (patch.endTime) event.end = (patch.endDate || patch.date || date) + ' ' + patch.endTime;
      return { ok: true, data: structuredClone(event) };
    },
    async deleteEvent() { throw Error('测试不应触发删除'); },
  };
  const state = createShortTermStateStore();
  return {
    calendar, state,
    say(text: string, action: CalendarAction) {
      return handleCalendarAgentRequest({
        calendar, state, text, now, timezone: 'Asia/Shanghai', messageId: 'travel-test',
        presentation: 'wechat', decisionClient: { decide: async () => action }, saveInteractionState: async () => {},
      });
    },
  };
}

describe('微信跨地点短间隔提醒', () => {
  it.each([1, 20, 44])('间隔 %i 分钟，按真实起止提示', minutes => {
    const other = { ...second, start: date + ' 15:' + String(minutes).padStart(2, '0') };
    expect(findAgendaWarnings([other, first]).map(formatAgendaWarning))
      .toEqual(['“拜访”和“复盘”在不同地点，中间只隔 ' + minutes + ' 分钟，赶路可能偏紧。']);
  });

  it('零间隔沿用原提示，达到 45 分钟不提示，重叠时只报冲突', () => {
    const lines = (time: string) => findAgendaWarnings([first, { ...second, start: date + ' ' + time }]).map(formatAgendaWarning);
    expect(lines('15:00')).toEqual(['“拜访”和“复盘”在不同地点，中间没留赶路时间。']);
    expect(lines('15:45')).toEqual([]);
    expect(lines('14:55')).toEqual(['“拜访”和“复盘”的时间重叠。']);
  });

  it.each(['东馆', '东馆二层', '腾讯会议', '123 456 789', '待定', ''])('地点为“%s”时不猜测需要赶路', location => {
    expect(findAgendaWarnings([first, { ...second, location }])).toEqual([]);
  });

  it('缺结束时间或标为空闲时不推测赶路风险', () => {
    expect(findAgendaWarnings([{ ...first, end: undefined }, second])).toEqual([]);
    expect(findAgendaWarnings([first, { ...second, busy: false }])).toEqual([]);
  });

  it('整条回复最多两条，只跟本轮实际动过时间或地点的日程比较', () => {
    const third = { ...first, id: 'c', title: '核对', start: date + ' 16:15', end: date + ' 17:10' };
    const fourth = { ...second, id: 'd', title: '晚餐', start: date + ' 17:30', end: date + ' 18:00' };
    const all = [first, second, third, fourth];
    expect(findAgendaWarnings(all)).toHaveLength(2);
    expect(formatWriteTravelWarnings(all, all.map(event => ({ kind: 'create', ok: true, event, eventId: event.id })))).toHaveLength(2);
    expect(formatWriteTravelWarnings(all, [
      { kind: 'create', ok: false, event: first, eventId: first.id },
      { kind: 'update', ok: true, event: second, eventId: second.id, changedFields: { notes: '备注' } },
      { kind: 'create', ok: true, event: fourth, eventId: fourth.id },
    ])).toEqual(['“核对”和“晚餐”在不同地点，中间只隔 20 分钟，赶路可能偏紧。']);
  });

  it('新建和跨日改期成功后都提示与目标日已有日程之间的短间隔', async () => {
    const created = await fixture([first]).say('明天15:20到16:00在西馆复盘', {
      type: 'create_event', event: { date, title: second.title, location: second.location, startTime: '15:20', endTime: '16:00' },
    });
    expect(created.ok).toBe(true);
    expect(created.reply).toContain(message);
    const before = { ...second, start: today + ' 10:00', end: today + ' 10:40' };
    const moved = await fixture([first, before]).say('把今天的复盘改到明天15:20到16:00', {
      type: 'update_event', target: { kind: 'event_query', date: today, title: before.title },
      patch: { date, startTime: '15:20', endTime: '16:00' },
    });
    expect(moved.ok).toBe(true);
    expect(moved.reply).toContain(message);
  });

  it('查某天和早晚报都显示相同的赶路提示', async () => {
    const data = [first, second];
    const query = await fixture(data).say('明天有哪些安排', { type: 'list_events', date });
    expect(query.reply).toContain(message);
    for (const briefingType of ['morning', 'evening'] as const) {
      const day = briefingType === 'morning' ? date : today;
      const { calendar, state } = fixture(data);
      const briefing = await executeDailyBriefing({
        calendar, state, briefingType, presentation: 'wechat', today: day, now: day + 'T08:00:00+08:00',
      });
      expect(briefing.reply).toContain(message);
    }
  });
});
