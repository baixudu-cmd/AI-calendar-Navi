// 用合成日历验证微信早晚报的时间、地点、会议号和赶场提示。
import { describe, expect, it, vi } from 'vitest';
import { executeDailyBriefing } from '../src/briefing/index.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';
import { runProactiveBriefing, createMemoryProactiveMessageStore } from '../src/live/proactive-briefing.js';
import { describeCalendarDay, findAgendaWarnings, formatBriefingEventLine } from '../src/reply/event-format.js';
import { createShortTermStateStore } from '../src/state/index.js';

const today = '2027-04-11';
const tomorrow = '2027-04-12';
const now = '2027-04-11T08:00:00+08:00';
const presentation = 'wechat' as const;

// 模拟日历只提供合成事项，写入方法单独计数。
function calendarWith(events: FeishuCalendarEvent[]) {
  const rejectWrite = async () => { throw Error('早报不能写日历'); };
  return {
    listEvents: vi.fn(async () => ({ ok: true as const, data: events })),
    createEvent: vi.fn(rejectWrite), updateEvent: vi.fn(rejectWrite), deleteEvent: vi.fn(rejectWrite),
  };
}

describe('微信早晚报日程行', () => {
  it('主动早报和微信主动询问显示同样的时间、地点、会议号与提醒', async () => {
    const events = [
      { id: 'lunch', title: '午餐', start: today + ' 12:00', end: today + ' 12:40', location: '青竹街餐厅' },
      { id: 'call', title: '供应商电话', start: today + ' 09:40', end: today + ' 10:10', location: '线上', notes: '会议号：123 456 789\n联系人电话 13901234567' },
      { id: 'review', title: '审材料', start: '09:00', end: '09:45', location: '松风路展厅\n二层' },
      { id: 'sample', title: '看样', start: today + ' 11:00', end: today + ' 12:00', location: '观云工作室' },
    ];
    const calendar = calendarWith(events);
    const state = createShortTermStateStore();
    const common = { today, now, calendar, presentation };
    const morning = await executeDailyBriefing({ ...common, state, briefingType: 'morning' });
    const proactive = await runProactiveBriefing({ ...common, mode: 'morning', store: createMemoryProactiveMessageStore() });
    expect(morning.ok && proactive.ok).toBe(true);
    expect(morning.reply).toBe(proactive.message);
    expect(morning.reply).toContain('今天有 4 项安排，最早 09:00 开始，上午排得紧，下午 13:30–18:00 空着。\n1. 09:00—09:45 审材料 · 松风路展厅 二层');
    expect(morning.reply).toContain('2. 09:40—10:10 供应商电话 · 线上 · 会议号 123 456 789');
    expect(morning.reply).toContain('“审材料”和“供应商电话”的时间重叠。');
    expect(morning.reply).toContain('“看样”和“午餐”在不同地点，中间没留赶路时间。');
    expect(morning.reply).not.toContain('13901234567');
    expect(state.snapshot().briefing_items?.[1]).toMatchObject({ itemNumber: 2, eventId: 'call' });
    for (const call of [calendar.createEvent, calendar.updateEvent, calendar.deleteEvent]) expect(call).not.toHaveBeenCalled();
  });

  it('跨日保留真实起止，缺结束时间时只显示开始', () => {
    const event = { id: 'late', title: '上线复核', start: '23:30', end: tomorrow + 'T00:45', location: '腾讯会议 987 654 321', notes: '会议号 987654321' };
    const line = formatBriefingEventLine(event, 1, today, { presentation, now });
    expect(line).toBe('1. 今天（4月11日） 23:30至明天（4月12日） 00:45 上线复核 · 腾讯会议 987 654 321');
    expect(formatBriefingEventLine({ ...event, end: undefined }, 1, today, { presentation, now })).toBe('1. 23:30 上线复核 · 腾讯会议 987 654 321');
    expect(formatBriefingEventLine({ ...event, start: today, end: tomorrow }, 1, today, { presentation, now })).toContain('1. 全天 上线复核');
  });

  it('只读到部分日历时保留已知安排，不把已读数量说成全天总数', async () => {
    const events = [{ id: 'fixture', title: '复核材料', start: today + ' 14:00', end: today + ' 14:25' }];
    const calendar = { ...calendarWith(events), listEvents: async () => ({ ok: true as const, data: events, partial: true }) };
    const result = await executeDailyBriefing({ today, now, calendar, presentation, state: createShortTermStateStore(), briefingType: 'morning' });
    expect(result.reply).toContain('这次只读到 1 项日程。\n1. 14:00—14:25 复核材料');
    expect(result.reply).not.toContain('今天有 1 项安排');
  });

  it('空日程直接说没有安排，只有一场时报出真实起点', () => {
    expect(describeCalendarDay([], tomorrow, '明天')).toBe('明天没有日程。');
    expect(describeCalendarDay([{ id: 'one', title: '复核材料', start: tomorrow + ' 14:00', end: tomorrow + ' 15:00' }], tomorrow, '明天'))
      .toBe('明天只有一项安排，14:00 开始。');
  });

  it('全天排得紧时给一句节奏，日程清单继续显示全部序号', async () => {
    const events = [
      { id: 'a', title: '审核图纸', start: '09:00', end: '10:30' },
      { id: 'b', title: '校对预算', start: '10:45', end: '12:00' },
      { id: 'c', title: '走查现场', start: '13:30', end: '15:30' },
      { id: 'd', title: '交付核对', start: '15:50', end: '18:00' },
    ].map(event => ({ ...event, start: `${tomorrow} ${event.start}`, end: `${tomorrow} ${event.end}` }));
    const result = await executeDailyBriefing({
      today, now, calendar: calendarWith(events), presentation, state: createShortTermStateStore(), briefingType: 'evening',
    });
    expect(result.reply).toContain('明天有 4 项安排，最早 09:00 开始，上午和下午都排得紧。');
    expect(result.reply).toContain('4. 15:50—18:00 交付核对');
  });

  it('缺少占用结束时间时不判断空档或日程密度', () => {
    const events = [
      { id: 'known', title: '核对样品', start: '09:00', end: '11:55' },
      { id: 'unknown', title: '现场验收', start: '13:30' },
    ];
    expect(describeCalendarDay(events, today, '今天')).toBe('今天有 2 项安排，最早 09:00 开始。');
  });

  it('只提示有完整时间的冲突，零间隔的线上会议与同一地点无需赶场', () => {
    const events = [
      { id: 'unknown', title: '时间一半', start: '08:30', location: '青竹街餐厅' },
      { id: 'review', title: '审材料', start: '09:00', end: '09:30', location: '松风路展厅' },
      { id: 'free', title: '不占用时间', start: '09:15', end: '09:45', busy: false },
      { id: 'call', title: '视频会议', start: '09:30', end: '10:00', location: 'https://meeting.example.test/984' },
      { id: 'sample', title: '看样', start: '10:00', end: '11:00', location: '观云工作室' },
      { id: 'wrap', title: '结项', start: '11:00', end: '11:30', location: '观云工作室' },
      { id: 'lunch', title: '午餐', start: '11:30', end: '12:00', location: '青竹街餐厅' },
    ];
    expect(findAgendaWarnings(events, { day: today }).map(({ kind, first, second }) => [kind, first.id, second.id])).toEqual([
      ['no_travel_gap', 'wrap', 'lunch'],
    ]);
    expect(findAgendaWarnings(events, { day: today, focusEventId: 'sample' })).toEqual([]);
    const datedEvents = events.map(event => ({ ...event, start: `${today} ${event.start}`, end: event.end ? `${today} ${event.end}` : undefined }));
    expect(findAgendaWarnings(datedEvents, { day: tomorrow })).toEqual([]);
  });
});
