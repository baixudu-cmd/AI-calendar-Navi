// 在内存里核对待办、提醒和日历的实际结果，包含冲突续接与热撤回。
import { expect, it, vi } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';
import type { CalendarAction, EventDraft } from '../src/contract/index.js';
import { createMemorySeedLiteStore } from '../src/seed-lite/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { confirmationContext } from '../src/state/confirmation-context.js';
import { createMemoryWechatReminderStore } from '../src/wechat-reminder/index.js';

const base = Date.parse('2026-12-11T09:00:00+08:00');
const date = '2026-12-11';
const todo = { seedId: 'seed_one', title: '买咖啡豆', notes: '两袋' };
const event = { title: todo.title, date, startTime: '14:30', endTime: '15:30' };
const remove = { type: 'request_delete_event', target: { kind: 'last_event', eventId: 'new' } } as const;

function setup() {
  let state = createShortTermStateStore();
  const seedStore = createMemorySeedLiteStore([todo]);
  const reminders = createMemoryWechatReminderStore();
  const events: FeishuCalendarEvent[] = [];
  let complete = true, failure = false, n = 0;
  const calendar = {
    listEvents: vi.fn(async () => ({ ok: true as const, data: structuredClone(events), complete })),
    createEvent: vi.fn(async (draft: EventDraft) => {
      if (failure) return { ok: false as const, code: 'not_found' as const, message: '写入失败' };
      const actual = { id: 'new', title: draft.title, start: date + ' ' + draft.startTime,
        end: date + ' ' + draft.endTime, notes: draft.notes };
      events.push(actual);
      return { ok: true as const, data: structuredClone(actual) };
    }),
    async updateEvent(): Promise<never> { throw Error('未授权改动'); },
    deleteEvent: vi.fn(async ({ eventId }: { eventId: string }) => {
      const i = events.findIndex(item => item.id === eventId);
      if (i < 0) throw Error('目标不存在');
      events.splice(i, 1);
      return { ok: true as const, data: { eventId } };
    }),
  };
  const send = (text: string, action: CalendarAction, elapsed = 0) => handleCalendarAgentRequest({
    now: new Date(base + elapsed).toISOString(), messageId: 'msg-' + (++n), timezone: 'Asia/Shanghai',
    state, calendar, text, presentation: 'wechat', seedStore, wechatReminderStore: reminders,
    decisionClient: { decide: async () => action },
  });
  return {
    events, seedStore, calendar, reminders, send, state: () => state.snapshot(),
    restart() { state = createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot()))); },
    incomplete() { complete = false; }, fail() { failure = true; },
    busy() { events.push({ id: 'old', title: '开会', start: date + ' 14:30', end: date + ' 15:15' }); },
    create: () => send('今天14:30买咖啡豆，1小时', { type: 'create_event', event }),
    move: () => send('把买咖啡豆排到今天14:30', { type: 'create_event', event: { ...event, sourceIds: [todo.seedId] } }),
    confirm: () => send('选第一个', { type: 'confirm_create', confirmed: true, optionNumber: 1,
      confirmationRef: confirmationContext(state.snapshot(), new Date(base).toISOString()).find(c => c.kind === 'conflict')?.ref }),
  };
}

it('日历成功后才完成原待办，保留原备注', async () => {
  const f = setup();
  expect((await f.move()).reply).toContain('并从待办中划掉');
  expect(f.events).toMatchObject([{ title: todo.title, notes: todo.notes }]);
  expect(await f.seedStore.list()).toEqual([]);
});
it.each(['incomplete', 'fail'] as const)('日历失败或未读全时待办保留 %s', async method => {
  const f = setup();
  f[method]();
  expect((await f.move()).reply).not.toContain('划掉');
  expect(await f.seedStore.list()).toHaveLength(1);
  expect(f.events).toHaveLength(0);
});
it('未收到待办完成回执时不谎报划掉', async () => {
  const f = setup();
  f.seedStore.complete = () => f.seedStore.list();
  const result = await f.move();
  expect(result.reply).not.toContain('并从待办中划掉');
  expect(result.postWriteWarning).toBeTruthy();
  expect(f.events).toHaveLength(1);
});
it.each([false, true])('冲突预览保留来源，确认时重新查待办，已被移除 %s', async stale => {
  const f = setup();
  f.busy();
  expect((await f.move()).actionType).toBe('create_conflict');
  expect(await f.seedStore.list()).toHaveLength(1);
  f.restart();
  if (stale) await f.seedStore.complete([todo.seedId]);
  const result = await f.confirm();
  expect(result.ok).toBe(!stale);
  expect(f.events).toHaveLength(stale ? 1 : 2);
  expect(result.reply.includes('并从待办中划掉')).toBe(!stale);
  expect(await f.seedStore.list()).toEqual([]);
});
it.each([0, 60_000, 300_000])('刚建单场在 %i 毫秒内可直接撤回，清掉关联提醒', async elapsed => {
  const f = setup();
  expect((await f.create()).ok).toBe(true);
  f.restart();
  expect(f.state().last_event?.createdByBotAt).toBe(new Date(base).toISOString());
  expect((await f.reminders.list()).length).toBeGreaterThan(0);
  const result = await f.send('刚才那个删掉', remove, elapsed);
  expect(result.reply).toContain('记回来');
  expect(result.reply).toContain(event.title);
  expect(f.state().last_event).toBeUndefined();
  expect(f.state().pending_delete).toBeUndefined();
  expect(f.events).toEqual([]);
  expect(await f.reminders.list()).toEqual([]);
});
it.each([300_001, -1])('不在有效期只预览 %i', async elapsed => {
  const f = setup();
  await f.create();
  expect((await f.send('刚才那个删掉', remove, elapsed)).actionType).toBe('request_delete_event');
  expect(f.state().pending_delete).toBeDefined();
  expect(f.events).toHaveLength(1);
});
it.each([{ notes: '现场补充' }, { location: '三楼' }, { end: date + ' 16:30' }, { recurrenceId: 'instance' }])(
  '外部改动或重复实例不能热删 %o', async patch => {
    const f = setup();
    await f.create();
    Object.assign(f.events[0], patch);
    await f.send('刚才那个删掉', remove);
    expect(f.state().pending_delete).toBeDefined();
    expect(f.calendar.deleteEvent).not.toHaveBeenCalled();
  });
it('回读截断不能热删', async () => {
  const f = setup();
  await f.create();
  f.incomplete();
  expect((await f.send('刚才那个删掉', remove)).ok).toBe(false);
  expect(f.events).toHaveLength(1);
});
it('按日期标题删除刚建的场次仍出预览', async () => {
  const f = setup();
  await f.create();
  await f.send('删掉今天买咖啡豆', { type: 'request_delete_event', target: { kind: 'event_query', title: event.title, date } });
  expect(f.state().pending_delete).toBeDefined();
  expect(f.events).toHaveLength(1);
});
it('查询不能续发热删资格', async () => {
  const f = setup();
  await f.create();
  await f.send('今天什么安排', { type: 'list_events', date });
  expect(f.state().last_event?.createdByBotAt).toBeUndefined();
  await f.send('刚才那个删掉', remove);
  expect(f.calendar.deleteEvent).not.toHaveBeenCalled();
});

it('确认前原待办改过名字，不能把新内容按旧约定划掉', async () => {
  const f = setup();
  f.busy();
  await f.move();
  await f.seedStore.update([todo.seedId], { title: '借投影仪' });
  expect((await f.confirm()).ok).toBe(false);
  expect(f.events).toHaveLength(1);
  expect(await f.seedStore.list()).toMatchObject([{ title: '借投影仪' }]);
});
