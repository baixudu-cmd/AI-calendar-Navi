// 从合成日历和待办生成微信早晚报，核对列表和操作使用同一套序号。
import { describe, expect, it, vi } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { executeDailyBriefing } from '../src/briefing/index.js';
import { createMemoryProactiveMessageStore, runProactiveBriefing } from '../src/live/proactive-briefing.js';
import { createMemorySeedLiteStore, type SeedLiteItem } from '../src/seed-lite/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { buildStatusOverview } from '../src/status-overview/index.js';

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
  it('总览按收件箱顺序列出全部活跃待办', () => {
    const reply = buildStatusOverview({ state: {}, seedItems: seeds, today, now, presentation });
    expect(reply.match(/^\d+\. .+$/gm)).toEqual([
      '1. 归档图纸（下周日）', '2. 核对预算（今天截止）', '3. 整理照片',
      '4. 对接场地（下周五截止）', '5. 补交协议（明天）',
    ]);
    expect(reply).not.toMatch(/另有|搁置项目|分钟|可拆分/);
  });

  it('查看待办列出全部活跃项目，未调用模型、日历或提醒', async () => {
    const input = fixture();
    const decide = vi.fn(async () => { throw new Error('不应调用模型'); });
    const actual = await handleCalendarAgentRequest({
      ...input, now, presentation, text: '查看待办', decisionClient: { decide },
    });
    expect(actual.ok).toBe(true);
    for (const [index, item] of seeds.filter(item => !item.status).entries()) {
      expect(actual.reply).toContain(`${index + 1}. ${item.title}`);
    }
    expect(input.state.snapshot().seed_items?.map(item => item.seedId)).toEqual(['later', 'soon', 'low', 'high', 'next']);
    expect(actual.reply).not.toMatch(/另有|搁置项目/);
    expect(await input.seedStore.list()).toHaveLength(seeds.length);
    expect(decide).not.toHaveBeenCalled();
    for (const operation of Object.values(input.calendar)) expect(operation).not.toHaveBeenCalled();
  });

  it('一份混合待办列表的编号可以直接用来调整和完成待办', async () => {
    const input = fixture();
    const decide = vi.fn()
      .mockResolvedValueOnce({ type: 'manage_todos', operation: 'update', target: { itemNumber: 3 }, patch: { targetDate: '2027-04-16' } })
      .mockResolvedValueOnce({ type: 'manage_todos', operation: 'complete', target: { itemNumber: 2 } });
    const request = { ...input, now, presentation, decisionClient: { decide } };
    const list = await handleCalendarAgentRequest({ ...request, text: '查看待办' });
    expect(list.reply).toContain('3. 整理照片');
    const edit = await handleCalendarAgentRequest({ ...request, text: '把第 3 个挪到周五' });
    expect(edit.ok).toBe(true);
    expect((await input.seedStore.list())[2]).toMatchObject({ seedId: 'low', targetDate: '2027-04-16' });
    const done = await handleCalendarAgentRequest({ ...request, text: '第 2 个完成了' });
    expect(done.ok).toBe(true);
    expect((await input.seedStore.list()).map(item => item.seedId)).toEqual(['later', 'low', 'high', 'next', 'shelved']);
    for (const operation of Object.values(input.calendar)) expect(operation).not.toHaveBeenCalled();
  });

  it('手动日报和主动早报都显示完整的待办编号', async () => {
    const manual = fixture();
    const result = await executeDailyBriefing({ ...manual, briefingType: 'morning', now, today, presentation });
    const proactive = await runProactiveBriefing({
      ...fixture(), mode: 'morning', today, now, presentation, store: createMemoryProactiveMessageStore(),
    });
    for (const reply of [result.reply, proactive.message]) {
      expect(reply).toContain('1. 09:00—09:30 看图纸');
      expect(reply).toContain('3. 整理照片');
      expect(reply).toContain('5. 补交协议');
      expect(reply).not.toMatch(/另有|搁置项目/);
      expect(reply).not.toContain('2027年4月11日 星期日 09:00');
    }
    expect(manual.state.snapshot().briefing_items?.[0]).toMatchObject({ itemNumber: 1, eventId: 'e1' });
  });
});
