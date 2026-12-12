// 混合转写使用合成模型动作、内存日历和模拟的待办投递回执。
import { expect, it } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import { createModelDecisionClient } from '../src/decision/model/client.js';
import { createMemorySeedLiteStore } from '../src/seed-lite/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { validateToolCall } from '../src/tool-contract/index.js';

const text = '把明天下午的会改到后天三点，再记下补打印纸，周五早上九点提醒我交报销';
const update = {
  toolName: 'calendar.update_event',
  arguments: {
    target: { kind: 'event_query', date: '2026-12-15', timeWindow: 'afternoon' },
    patch: { date: '2026-12-16', startTime: '15:00', startTimeEvidence: '下午的会改到后天三点' },
  },
};
const todo = { toolName: 'assistant.remember_todo', arguments: { title: '补打印纸', autoSchedule: false } };
const reminder = {
  toolName: 'assistant.remind_todo',
  arguments: { title: '交报销', reminderAt: '2026-12-18 09:00', startTimeEvidence: '早上九点' },
};
function compose(...steps: unknown[]) {
  return { toolName: 'assistant.compose_turn', arguments: { steps } };
}

async function simulate(last: unknown = reminder, transcript = text, failUpdate = false) {
  const store = createMemorySeedLiteStore();
  const state = createShortTermStateStore();
  const writes: import('../src/calendar/feishu/types.js').UpdateEventInput[] = [];
  let event = { id: 'meeting', title: '项目复盘', start: '2026-12-15 14:00', end: '2026-12-15 15:00' };
  const response = await handleCalendarAgentRequest({
    presentation: 'wechat', voiceTranscript: true, text: transcript,
    now: '2026-12-14T08:00:00+08:00', timezone: 'Asia/Shanghai',
    requestId: 'isolated-request', messageId: 'isolated-voice', state,
    saveInteractionState: async () => {},
    decisionClient: createModelDecisionClient({
      model: 'isolated', transport: async () => ({ content: JSON.stringify(compose(update, todo, last)) }),
    }),
    seedStore: {
      ...store,
      async getTodoReminder(id) {
        const item = (await store.list()).find(item => item.seedId === id);
        return item?.reminderAt === reminder.arguments.reminderAt
          ? { status: 'scheduled', dueAt: '2026-12-18T01:00:00.000Z' } : undefined;
      },
    },
    calendar: {
      listEvents: async query => ({ ok: true, data: query.date && !event.start.startsWith(query.date) ? [] : [event] }),
      async updateEvent(input) {
        writes.push(input);
        if (failUpdate) return { ok: false, code: 'network_error', message: '模拟请求失败' };
        event = { ...event, start: input.patch.date + ' ' + input.patch.startTime, end: '2026-12-16 16:00' };
        return { ok: true, data: event };
      },
      createEvent: async () => { throw Error('不应新增日程'); },
      deleteEvent: async () => { throw Error('不应删除日程'); },
    },
  });
  return { response, receipts: state.snapshot().turn_receipts, todos: await store.list(), writes };
}

it('一条语音按实际回执完成改期、待办和微信提醒', async () => {
  const { response, receipts, todos, writes } = await simulate();
  expect(response, response.reply).toMatchObject({ ok: true, actionType: 'compose_turn', calendarChanged: true });
  expect(writes).toMatchObject([{ eventId: 'meeting', patch: { date: '2026-12-16', startTime: '15:00' } }]);
  expect(todos.map(item => item.title).sort()).toEqual(['交报销', '补打印纸']);
  expect(todos.find(item => item.title === '交报销')?.reminderAt).toBe('2026-12-18 09:00');
  expect(receipts).toMatchObject([{ status: 'complete', completedCount: 3 }]);
  for (const fact of ['项目复盘', '15:00', '补打印纸', '交报销', '09:00']) expect(response.reply).toContain(fact);
});

it('只给了提醒时段时保留已办结果，单独追问提醒钟点', async () => {
  const last = { toolName: 'assistant.clarify', arguments: {
    missing: ['startTime'], responseMode: 'ask', createDraft: { title: '交报销', date: '2026-12-18' },
  } };
  const { response, writes, todos } = await simulate(last, text.replace('九点', ''));
  expect(response.ok, response.reply).toBe(true);
  expect(writes).toHaveLength(1);
  expect(todos.map(item => item.title)).toEqual(['补打印纸']);
  for (const fact of ['项目复盘', '补打印纸', '交报销', '？']) expect(response.reply).toContain(fact);
});

it('改期没有回执时停止后续操作，不报告全部完成', async () => {
  const { response, receipts, todos } = await simulate(reminder, text, true);
  expect(response.ok).toBe(false);
  expect(todos).toEqual([]);
  expect(receipts).toMatchObject([{ status: 'uncertain', completedCount: 0 }]);
});

it('不能在组合里执行第二次改期、删除或编造时间', () => {
  const validate = (...steps: unknown[]) => validateToolCall(compose(...steps), { sourceText: text });
  expect(validate(update, todo, reminder)).toMatchObject({ ok: true });
  expect(validate(update, update, todo).ok).toBe(false);
  expect(validate({ ...update, arguments: { ...update.arguments,
    target: { ...update.arguments.target, eventId: 'raw' } } }, todo).ok).toBe(false);
  expect(validate(update, { toolName: 'assistant.clarify', arguments: { missing: ['confirmed'] } }).ok).toBe(false);
  expect(validate(update, { toolName: 'calendar.delete_event', arguments: { target: { kind: 'last_event' } } }).ok).toBe(false);
  for (const patch of [{ startTime: '16:00', startTimeEvidence: '下午的会改到后天三点' }, { date: '2026-12-15', notes: '' }])
    expect(validate({ ...update, arguments: { ...update.arguments, patch } }, todo).ok).toBe(false);
});
