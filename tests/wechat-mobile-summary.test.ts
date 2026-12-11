// 从合成日历和待办生成微信早晚报，并验证展开指令只读。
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
  it('总览先显示高优与临期事项，只展示三项', () => {
    const reply = buildStatusOverview({ state: {}, seedItems: seeds, today, now, presentation });
    expect(reply.indexOf('对接场地')).toBeLessThan(reply.indexOf('核对预算'));
    expect(reply.indexOf('核对预算')).toBeLessThan(reply.indexOf('补交协议'));
    expect(reply).toContain('核对预算（今天截止）');
    expect(reply).toContain('另有 2 项待办，回“查看待办”展开。');
    expect(reply).not.toMatch(/归档图纸|整理照片|搁置项目|分钟|可拆分/);
  });

  it('查看待办展开全部活跃项目，未调用模型、日历或提醒', async () => {
    const input = fixture();
    const decide = vi.fn(async () => { throw new Error('不应调用模型'); });
    const actual = await handleCalendarAgentRequest({
      ...input, now, presentation, text: '查看待办', decisionClient: { decide },
    });
    expect(actual.ok).toBe(true);
    for (const item of seeds.filter(item => !item.status)) expect(actual.reply).toContain(item.title);
    expect(actual.reply).not.toMatch(/另有|搁置项目/);
    expect(await input.seedStore.list()).toHaveLength(seeds.length);
    expect(decide).not.toHaveBeenCalled();
    for (const operation of Object.values(input.calendar)) expect(operation).not.toHaveBeenCalled();
  });

  it('手动日报和主动早报共享短行与同样的待办上限', async () => {
    const manual = fixture();
    const result = await executeDailyBriefing({ ...manual, briefingType: 'morning', now, today, presentation });
    const proactive = await runProactiveBriefing({
      ...fixture(), mode: 'morning', today, now, presentation, store: createMemoryProactiveMessageStore(),
    });
    for (const reply of [result.reply, proactive.message]) {
      expect(reply).toContain('1. 09:00 看图纸\n\n待办');
      expect(reply).toContain('另有 2 项待办，回“查看待办”展开。');
      expect(reply).not.toContain('2027年4月11日 星期日 09:00');
    }
    expect(manual.state.snapshot().briefing_items?.[0]).toMatchObject({ itemNumber: 1, eventId: 'e1' });
  });
});
