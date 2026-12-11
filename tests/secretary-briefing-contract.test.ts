// 秘书式交代的业务合同测试：脚本化模型只验证既有流程如何处理决策，不代表真实模型理解准确率。
import { describe, expect, it } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { createModelDecisionClient } from '../src/decision/model/client.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { createMemorySeedLiteStore } from '../src/seed-lite/index.js';
import type { CalendarAdapter } from '../src/calendar/action-executor.js';

// 所有日历方法都只操作计数；预览、追问和讨论不能创建实际事件。
async function run(text: string, call: unknown) {
  const state = createShortTermStateStore(), seedStore = createMemorySeedLiteStore();
  let writes = 0, reads = 0, prompt = '', decisions = 0;
  const calendar: CalendarAdapter = {
    async listEvents() { reads += 1; return { ok: true, data: [] }; },
    async createEvent() { writes += 1; throw Error('本测试不允许创建日程'); },
    async updateEvent() { writes += 1; throw Error('本测试不允许修改日程'); },
    async deleteEvent() { writes += 1; throw Error('本测试不允许删除日程'); },
  };
  const client = createModelDecisionClient({ model: 'scripted-fixture', transport: async request => {
    decisions += 1; prompt = request.messages[0].content;
    return { content: JSON.stringify(call) };
  } });
  const result = await handleCalendarAgentRequest({ text, requestId: 'secretary_fixture', messageId: 'secretary_fixture', state, seedStore, calendar, now: '2026-10-31T08:00:00+08:00', timezone: 'Asia/Shanghai', saveInteractionState: async () => {}, decisionClient: { decide: client.decide, replyToTurn: async () => ({ ok: false }) } });
  return { state, seedStore, result, writes, reads, prompt, decisions };
}

describe('secretary-style business briefs', () => {
  it.each([
    { text: '以后要给陈越发材料，先记着', title: '给陈越发材料' },
    { text: '下周一把报销办了，回头处理', title: '办理报销', date: '2026-11-02' },
    { text: '周二下午核对合同，先记一下，暂时别安排', title: '核对合同', date: '2026-11-03', preferredWindow: 'afternoon' },
  ])('keeps a casual note as a todo without demanding a time: $text', async item => {
    const f = await run(item.text, { toolName: 'assistant.remember_todo', arguments: { title: item.title, autoSchedule: false, ...(item.date ? { date: item.date } : {}), ...(item.preferredWindow ? { preferredWindow: item.preferredWindow } : {}) } });
    expect(f.result.ok).toBe(true);
    expect(f.writes).toBe(0); expect(f.reads).toBe(0);
    const todos = await f.seedStore.list();
    expect(todos).toHaveLength(1); expect(todos[0].title).toBe(item.title);
    if (item.date) expect(todos[0].targetDate).toBe(item.date);
    if (item.preferredWindow) expect(todos[0].preferredWindow).toBe(item.preferredWindow);
    expect(todos[0].startTime).toBeUndefined(); expect(todos[0].durationMinutes).toBeUndefined();
    expect(f.state.snapshot().pending_clarification).toBeUndefined();
    expect(f.result.reply).not.toContain('几点'); expect(f.decisions).toBe(1);
  });

  it.each(['明天下午帮我找45分钟和陈越沟通，在一号会议室', '明天下午和陈越沟通，你来安排，45分钟，在一号会议室'])('previews known-duration scheduling without asking given conditions again: %s', async text => {
    const f = await run(text, { toolName: 'calendar.propose_schedule', arguments: { date: '2026-11-01', preferredWindow: 'afternoon', items: [{ title: '和陈越沟通', durationMinutes: 45, location: '一号会议室' }] } });
    expect(f.result).toMatchObject({ ok: true, actionType: 'propose_schedule' });
    expect(f.writes).toBe(0); expect(f.reads).toBeGreaterThan(0);
    const pending = f.state.snapshot().pending_schedule!;
    expect(pending.date).toBe('2026-11-01'); expect(pending.options.length).toBeGreaterThan(0);
    for (const option of pending.options) {
      expect(option.items[0]).toMatchObject({ title: '和陈越沟通', durationMinutes: 45, date: '2026-11-01', location: '一号会议室' });
      expect(option.items[0].startTime >= '12:00' && option.items[0].endTime! <= '18:00').toBe(true);
    }
    expect(f.state.snapshot().pending_clarification).toBeUndefined();
    expect(f.result.reply).not.toContain('几点开始？'); expect(f.result.reply).not.toContain('哪一天？');
  });

  it.each([
    { text: '明天下午找个时间看报告，先给我方案', minutes: 45 },
    { text: '明天下午的资料整理你来安排，先让我看看', minutes: 60 },
  ])('labels duration assumptions in an unconfirmed preview: $text', async item => {
    const title = item.minutes === 45 ? '看报告' : '整理资料';
    const f = await run(item.text, { toolName: 'calendar.plan_range', arguments: { startDate: '2026-11-01', endDate: '2026-11-01', tasks: [{ id: 'task_material', title, durationMinutes: item.minutes, durationEstimated: true, preferredDate: '2026-11-01', preferredWindow: 'afternoon' }] } });
    expect(f.result).toMatchObject({ ok: true, actionType: 'plan_range' }); expect(f.writes).toBe(0);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan.status).toBe('draft'); expect(plan.tasks[0]).toMatchObject({ durationMinutes: item.minutes, durationEstimated: true, preferredDate: '2026-11-01', preferredWindow: 'afternoon' });
    expect(plan.items.length).toBeGreaterThan(0); expect(plan.items.every(part => part.startTime >= '12:00' && part.endTime <= '18:00')).toBe(true);
    expect(plan.assumptions).toContain(`${title}暂按${item.minutes}分钟估计。`);
    expect(f.result.reply).toContain('估计'); expect(f.result.reply).toMatch(/尚未写入日历|确认后再?写入日历/);
    expect(plan.tasks[0].location).toBeUndefined(); expect(f.state.snapshot().pending_clarification).toBeUndefined();
  });

  it.each([
    { text: '下周一下午和陈越在一号会议室见面，几点还没定', name: '陈越', date: '2026-11-02', location: '一号会议室', window: '下午' },
    { text: '下周二上午已经约好和林遥在二号会议室沟通，开始时间再补', name: '林遥', date: '2026-11-03', location: '二号会议室', window: '上午' },
  ])('asks only the missing start for an agreed meeting: $text', async item => {
    const title = `和${item.name}见面`;
    const f = await run(item.text, { toolName: 'assistant.clarify', arguments: { missing: ['startTime'], createDraft: { title, date: item.date, location: item.location, notes: item.window } } });
    expect(f.result).toMatchObject({ ok: true, actionType: 'clarify' }); expect(f.writes).toBe(0); expect(f.reads).toBe(0);
    expect(f.state.snapshot().conversation_context!.pending[0]).toMatchObject({ missing: ['startTime'], draft: { title, date: item.date, location: item.location, notes: item.window } });
    expect(f.result.reply).toContain(item.name); expect(f.result.reply).toContain('几点开始？');
    expect(f.result.reply).not.toContain('哪天'); expect(f.result.reply).not.toContain('多长时间');
    expect(f.state.snapshot().pending_schedule).toBeUndefined(); expect(f.state.snapshot().pending_plan).toBeUndefined();
  });

  it.each(['下周也许要和陈越碰一下，事情还没说定，先聊聊怎么考虑', '还没决定要不要开项目会，地点和日期都未定，先讨论是否有必要'])('does not turn tentative discussion into a calendar write: %s', async text => {
    const f = await run(text, { toolName: 'assistant.reply', arguments: { kind: 'discuss' } });
    expect(f.result.ok).toBe(true); expect(f.result.actionType).toBe('conversation_reply');
    expect(f.writes).toBe(0); expect(await f.seedStore.list()).toEqual([]);
    expect(f.state.snapshot().pending_plan).toBeUndefined(); expect(f.state.snapshot().pending_clarification).toBeUndefined();
  });

  it('includes the contextual secretary principles in the actual decision prompt', async () => {
    const f = await run('回头核对合同', { toolName: 'assistant.remember_todo', arguments: { title: '核对合同', autoSchedule: false } });
    expect(f.prompt).toContain('结合整句话和已有上下文理解');
    expect(f.prompt).toContain('没有具体时刻不代表每件事都需要追问');
    expect(f.prompt).toContain('已经授权生成待确认预览');
    expect(f.prompt).toContain('durationEstimated:true');
    expect(f.prompt).toContain('不能把预览假设说成已约定条件');
    expect(f.prompt).not.toContain('用户给了日期和事项但仅说早上、下午、晚上等粗时段，没有具体几点时，使用 assistant.clarify');
  });
});
