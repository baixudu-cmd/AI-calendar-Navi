// 微信单日查询从合成日历生成总览，专项问题仍沿用已核对的时段和讨论事实。
import { describe, expect, it, vi } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';
import type { CalendarAction } from '../src/contract/index.js';
import type { DialogueReplyInput } from '../src/dialogue/reply.js';
import { createShortTermStateStore } from '../src/state/index.js';

const now = '2026-12-11T08:00:00+08:00';
const date = '2026-12-12';
const tomorrow = [
  { id: 'budget', title: '核对预算', start: date + ' 09:00', end: date + ' 10:30' },
  { id: 'delivery', title: '验收交付', start: date + ' 10:40', end: date + ' 12:00', location: '一号厅' },
];

// 隔离日历只有读取能力。回复模型可录下事实，绝不会连接外部服务。
function fixture(action: CalendarAction, events: FeishuCalendarEvent[], complete = true) {
  const state = createShortTermStateStore();
  const listEvents = vi.fn(async () => ({ ok: true as const, data: events, complete }));
  const write = vi.fn(async () => { throw new Error('只读场景不执行日历写入'); });
  const replyToTurn = vi.fn(async (_facts: DialogueReplyInput) => ({ ok: true as const, reply: '下午没有查到日程安排。' }));
  const turn = (text: string) => handleCalendarAgentRequest({
    text, state, now, timezone: 'Asia/Shanghai', messageId: 'one', presentation: 'wechat',
    decisionClient: { decide: async () => action, replyToTurn },
    calendar: { listEvents, createEvent: write, updateEvent: write, deleteEvent: write },
  });
  return { turn, state, replyToTurn, listEvents, write };
}

describe('微信单日清单先说节奏', () => {
  it.each(['明天忙吗？', '明天有什么安排？'])('按真实日历直接回：%s', async text => {
    const f = fixture({ type: 'list_events', date }, tomorrow);
    const result = await f.turn(text);
    expect(result).toMatchObject({ ok: true, actionType: 'list_events' });
    expect(result.reply).toBe([
      '明天（12月12日）有 2 项安排，最早 09:00 开始，上午排得紧，下午 13:30–18:00 空着。',
      '1. 09:00—10:30 核对预算', '2. 10:40—12:00 验收交付 · 一号厅',
    ].join('\n'));
    expect(f.listEvents).toHaveBeenCalledTimes(1);
    expect(f.listEvents).toHaveBeenCalledWith({ date, range: undefined });
    expect(f.replyToTurn).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.state.snapshot().recent_event_items?.[1]).toMatchObject({ itemNumber: 2, eventId: 'delivery' });
  });

  it('同日起止仍按单日回复；完整空日历才说没有日程', async () => {
    const f = fixture({ type: 'list_events', range: { startDate: date, endDate: date } }, []);
    expect((await f.turn('周六有哪些安排？')).reply).toBe('明天（12月12日）没有日程。');
    expect(f.replyToTurn).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it('部分回读保留已看到的日程，不能确认空档', async () => {
    const f = fixture({ type: 'list_events', date }, tomorrow.slice(0, 1), false);
    expect((await f.turn('明天忙吗？')).reply).toBe('这次只读到 1 项日程。\n1. 09:00—10:30 核对预算');
    expect(f.replyToTurn).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it('明确问下午时不会把上午日程当成本轮答案', async () => {
    const f = fixture({ type: 'list_events', date }, tomorrow);
    expect((await f.turn('明天下午有没有安排？')).reply).toBe('下午没有查到日程安排。');
    expect(f.replyToTurn).toHaveBeenCalledTimes(1);
    expect(f.replyToTurn.mock.calls[0][0]).toMatchObject({
      events: [], queries: [{ complete: true, window: { label: '下午', from: '12:00', to: '18:00' } }],
    });
    expect(f.write).not.toHaveBeenCalled();
  });

  it('只差具体钟点且读不全时，带上已知事项和日期来问', async () => {
    const f = fixture({ type: 'clarify', missing: ['startTime'], question: '未经核对的草案文案',
      createDraft: { title: '样品复核', date, preferredWindow: 'afternoon' } }, [], false);
    const result = await f.turn('明天下午复核样品');
    expect(result.reply).toBe('「样品复核」定在明天（12月12日）下午几点？');
    expect(f.replyToTurn).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });
});
