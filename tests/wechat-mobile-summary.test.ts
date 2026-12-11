// 从合成日历和待办生成微信早晚报，核对列表和操作使用同一套序号。
import { describe, expect, it, vi } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { executeDailyBriefing } from '../src/briefing/index.js';
import { createMemoryProactiveMessageStore, runProactiveBriefing } from '../src/live/proactive-briefing.js';
import { createMemorySeedLiteStore, type SeedLiteItem } from '../src/seed-lite/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { buildStatusOverview } from '../src/status-overview/index.js';
import { resolveScheduleTodoTargets } from '../src/agent-api/todo-inbox.js';

const now = '2027-04-11T08:00:00+08:00';
const today = '2027-04-11';
const presentation = 'wechat' as const;
const seeds: SeedLiteItem[] = [
  { seedId: 'later', title: '归档图纸', targetDate: '2027-04-18', durationMinutes: 90, splitAllowed: true },
  { seedId: 'soon', title: '核对预算', deadline: today, durationMinutes: 60 },
  { seedId: 'low', title: '整理照片', priority: 3 },
  { seedId: 'high', title: '对接场地', priority: 1, deadline: '2027-04-16' },
  { seedId: 'next', title: '补交协议', targetDate: '2027-04-12' },
  { seedId: 'shelved', title: '搁置项目', status: 'shelved' },
];
const displayed = [seeds[1], seeds[4], seeds[3], seeds[0], seeds[2]];

// 日程和写入计数都留在内存。
function fixture() {
  const events = [{ id: 'e1', title: '看图纸', start: today + ' 09:00', end: today + ' 09:30' }];
  const calendar = {
    listEvents: vi.fn(async () => ({ ok: true as const, data: events })),
    createEvent: vi.fn(async () => { throw new Error('不应写入'); }),
    updateEvent: vi.fn(async () => { throw new Error('不应写入'); }),
    deleteEvent: vi.fn(async () => { throw new Error('不应写入'); }),
  };
  return { calendar, state: createShortTermStateStore(), seedStore: createMemorySeedLiteStore(seeds) };
}

describe('微信手机端待办和日报', () => {
  it('总览按紧迫程度和日期列出全部活跃待办', () => {
    const reply = buildStatusOverview({ state: {}, seedItems: seeds, today, now, presentation });
    expect(reply.match(/^\d+\. .+$/gm)).toEqual([
      '1. 核对预算（今天截止）', '2. 补交协议（明天）', '3. 对接场地（下周五截止）',
      '4. 归档图纸（下周日）', '5. 整理照片',
    ]);
    expect(reply).not.toMatch(/另有|搁置|普通优先级|分钟|可拆分/);
    const overdue = { seedId: 'past', title: '交税', deadline: '2027-04-10' };
    const withOverdue = buildStatusOverview({ state: {}, seedItems: [...seeds, overdue], today, now, presentation });
    expect(withOverdue).toContain('1. 交税');
    expect(withOverdue).toContain('2. 核对预算');
    expect(withOverdue).toContain('6. 整理照片');
  });

  it('查看待办列出全部活跃项目，未调用模型、日历或提醒', async () => {
    const input = fixture();
    const decide = vi.fn(async () => { throw new Error('不应调用模型'); });
    const actual = await handleCalendarAgentRequest({
      ...input, now, presentation, text: '查看待办', decisionClient: { decide },
    });
    expect(actual.ok).toBe(true);
    for (const [index, item] of displayed.entries()) {
      expect(actual.reply).toContain(`${index + 1}. ${item.title}`);
    }
    expect(input.state.snapshot().seed_items?.map(item => item.seedId)).toEqual(displayed.map(item => item.seedId));
    expect(input.state.snapshot().todo_list_view?.ids).toEqual(displayed.map(item => item.seedId));
    expect(actual.reply).not.toMatch(/另有|搁置项目/);
    expect(await input.seedStore.list()).toHaveLength(seeds.length);
    expect(decide).not.toHaveBeenCalled();
    for (const operation of Object.values(input.calendar)) expect(operation).not.toHaveBeenCalled();
  });

  it('一份混合待办列表的编号可以直接用来调整和完成待办', async () => {
    const input = fixture();
    const decide = vi.fn()
      .mockResolvedValueOnce({ type: 'manage_todos', operation: 'update', target: { itemNumber: 5 }, patch: { targetDate: today } })
      .mockResolvedValueOnce({ type: 'manage_todos', operation: 'complete', target: { itemNumber: 2 } });
    const request = { ...input, now, presentation, decisionClient: { decide } };
    const list = await handleCalendarAgentRequest({ ...request, text: '查看待办' });
    expect(list.reply).toContain('5. 整理照片');
    const edit = await handleCalendarAgentRequest({ ...request, text: '把第 5 个挪到今天' });
    expect(edit.ok).toBe(true);
    expect((await input.seedStore.list()).find(item => item.seedId === 'low')).toMatchObject({ targetDate: today });
    const proposal = await resolveScheduleTodoTargets({ type: 'propose_schedule', items: [{ target: { itemNumber: 2 } }] }, input.seedStore, input.state, { presentation, now });
    expect(proposal).toMatchObject({ ok: true, action: { items: [{ title: '补交协议', sourceIds: ['next'] }] } });
    const done = await handleCalendarAgentRequest({ ...request, text: '第 2 个完成了' });
    expect(done.ok).toBe(true);
    expect((await input.seedStore.list()).map(item => item.seedId)).toEqual(['later', 'soon', 'low', 'high', 'shelved']);
    for (const operation of Object.values(input.calendar)) expect(operation).not.toHaveBeenCalled();
  });

  it('原编号指向已取消的事项时不顺延到下一件，多编号在修改前一次核对', async () => {
    const input = fixture();
    const decide = vi.fn()
      .mockResolvedValueOnce({ type: 'manage_todos', operation: 'complete', target: { itemNumbers: [2, 4] } })
      .mockResolvedValueOnce({ type: 'manage_todos', operation: 'complete', target: { itemNumber: 2 } });
    const request = { ...input, now, presentation, decisionClient: { decide } };
    await handleCalendarAgentRequest({ ...request, text: '查看待办' });
    const done = await handleCalendarAgentRequest({ ...request, text: '第二和第四个弄完了' });
    expect(done).toMatchObject({ ok: true, reply: '好，「补交协议」、「归档图纸」做完了，我划掉了。' });
    const stale = await handleCalendarAgentRequest({ ...request, text: '第 2 件也完成了' });
    expect(stale.ok).toBe(false);
    expect(stale.reply).toContain('2. 对接场地');
    expect((await input.seedStore.list()).map(item => item.seedId)).toEqual(['soon', 'low', 'high', 'shelved']);
  });

  it('手动日报和主动早报都显示完整的待办编号', async () => {
    const manual = fixture();
    const result = await executeDailyBriefing({ ...manual, briefingType: 'morning', now, today, presentation });
    const proactive = await runProactiveBriefing({
      ...fixture(), mode: 'morning', today, now, presentation, store: createMemoryProactiveMessageStore(),
    });
    for (const reply of [result.reply, proactive.message]) {
      expect(reply).toContain('1. 09:00—09:30 看图纸');
      expect(reply).toContain('2. 补交协议');
      expect(reply).toContain('5. 整理照片');
      expect(reply).not.toMatch(/另有|搁置项目/);
      expect(reply).not.toContain('2027年4月11日 星期日 09:00');
    }
    expect(manual.state.snapshot().briefing_items?.[0]).toMatchObject({ itemNumber: 1, eventId: 'e1' });
  });
});
