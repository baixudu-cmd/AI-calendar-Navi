// 用内存日历和提醒测试跨月、闰日及截止条件，不接触真实账户。
import { expect, it } from 'vitest';
import { synchronizeCalendarWrite } from '../src/agent-api/post-write.js';
import { mapCreateEventPayload } from '../src/calendar/feishu/mapper.js';
import { expandRecurringDraft } from '../src/calendar/recurrence-expansion.js';
import { normalizeDecision, type EventDraft, type RecurrenceRuleDraft } from '../src/contract/index.js';
import { createShortTermStateStore } from '../src/state/index.js';
import { validateToolCall, toolCallToCalendarAction } from '../src/tool-contract/index.js';
import { createMemoryWechatReminderStore } from '../src/wechat-reminder/index.js';
import { buildActionReply } from '../src/reply/index.js';

const draft = { title: '合成设备结算', date: '2027-01-31', startTime: '09:00', endTime: '09:30' };

it.each([
  { date: '2027-01-31', frequency: 'monthly' as const, note: '碰到没有这一天的月份，会跳过那一次。' },
  { date: '2028-02-29', frequency: 'yearly' as const, note: '非闰年会跳过这一天。' },
])('微信仅在供应商确认重复日期后提示 $frequency 缺日', ({date, frequency, note}) => {
  const action = { type: 'create_recurring_event' as const, event: { ...draft, date, recurrence: { frequency } } };
  const data = { id: 'calendar-event', title: draft.title, start: date + ' 09:00', end: date + ' 09:30' };
  const options = { presentation: 'wechat' as const, now: '2026-12-11T10:00:00+08:00' };
  expect(buildActionReply(action, { ok: true, data: { ...data, recurrence: 'FREQ=' + frequency.toUpperCase() } }, options)).toContain(note);
  expect(buildActionReply(action, { ok: true, data }, options)).not.toContain(note);
});

// 展开固定范围，只断言实际发生日。
function dates(event: EventDraft & { recurrence: RecurrenceRuleDraft }, startDate: string, endDate: string) {
  return expandRecurringDraft(event, { startDate, endDate }).map(item => item.date);
}

it('月度规则跳过没有31日的月份，次数从起始日期累计', () => {
  const event = { ...draft, recurrence: { frequency: 'monthly', count: 4 } as const };
  expect(dates(event, '2027-01-01', '2027-12-31')).toEqual(['2027-01-31', '2027-03-31', '2027-05-31', '2027-07-31']);
  expect(dates(event, '2027-04-01', '2027-12-31')).toEqual(['2027-05-31', '2027-07-31']);
});

it('年度规则跳过正常年份和不闰的世纪年，保留用户给出的间隔', () => {
  const leap = { ...draft, date: '2096-02-29', recurrence: { frequency: 'yearly', interval: 2, count: 3 } as const };
  expect(dates(leap, '2096-01-01', '2110-01-01')).toEqual(['2096-02-29', '2104-02-29', '2108-02-29']);
});

it('截止日包含本日的开始，跨日实例仍覆盖实际结束日期', () => {
  const event = { ...draft, startTime: '23:30', endTime: '01:00', endDate: '2027-02-01', recurrence: { frequency: 'monthly', until: '2027-03-31' } as const };
  expect(dates(event, '2027-04-01', '2027-07-31')).toEqual(['2027-03-31']);
  expect(dates(event, '2027-05-01', '2027-07-31')).toEqual([]);
  expect(mapCreateEventPayload(event).recurrence).toBe('FREQ=MONTHLY;INTERVAL=1;UNTIL=20270331T155959Z');
});

it('跨夏令时的本地截止日用当天的偏移，首日时刻用首日的偏移', () => {
  const event = { ...draft, recurrence: { frequency: 'monthly', until: '2027-10-31' } as const };
  const payload = mapCreateEventPayload(event, 'America/New_York');
  expect(Number(payload.start_time.timestamp) * 1000).toBe(Date.parse('2027-01-31T14:00:00Z'));
  expect(payload.recurrence).toBe('FREQ=MONTHLY;INTERVAL=1;UNTIL=20271101T035959Z');
});

it('模型工具、业务动作与持久冲突状态保留同一份周期', () => {
  const recurrence = { frequency: 'monthly', interval: 2, until: '2027-07-31' } as const;
  const result = validateToolCall({ toolName: 'calendar.create_recurring_event', arguments: { ...draft, recurrence, startTimeEvidence: '九点' } }, { sourceText: '每两个月31日九点结算，到7月31日' });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const action = normalizeDecision(toolCallToCalendarAction(result.call));
  expect(action).toMatchObject({ ok: true, action: { type: 'create_recurring_event', event: { recurrence } } });
  const state = createShortTermStateStore({ pending_conflict: { conflicts: [{ title: '已有安排', start: '2027-01-31 09:00' }], action: { type: 'create_recurring_event', event: { ...draft, recurrence } } } });
  expect(state.snapshot().pending_conflict?.action).toMatchObject({ event: { recurrence } });
});

it.each([
  { frequency: 'yearly', count: 2, until: '2027-07-31' },
  { frequency: 'monthly', until: '2027-02-29' },
  { frequency: 'monthly', until: '2027-01-30' },
  { frequency: 'monthly', byWeekday: ['MO'] },
  { frequency: 'yearly', interval: 1.5 },
])('拒绝非法周期 %j', recurrence => {
  const result = validateToolCall({ toolName: 'calendar.create_recurring_event', arguments: { ...draft, recurrence, startTimeEvidence: '九点' } }, { sourceText: '每月九点结算' });
  expect(result.ok).toBe(false);
});

it('供应商只回显匹配的系列后登记微信提醒，滚动刷新会跳过空月份', async () => {
  const reminderStore = createMemoryWechatReminderStore();
  const recurrence = { frequency: 'monthly', until: '2027-03-31' } as const;
  const event = { ...draft, recurrence, reminderAtStart: true };
  const write = {
    action: { type: 'create_recurring_event' as const, event },
    data: { id: 'series_0', title: event.title, start: '2027-01-31 09:00', end: '2027-01-31 09:30' },
    state: createShortTermStateStore(), wechatReminderStore: reminderStore,
    now: '2027-01-30T00:00:00Z', timezone: 'Asia/Shanghai', defaultLeads: [],
  };
  const bad = await synchronizeCalendarWrite({ ...write, data: { ...write.data, recurrence: 'FREQ=MONTHLY' } });
  expect(bad).toContain('微信提醒同步失败');
  expect(await reminderStore.list()).toHaveLength(0);
  const confirmed = await synchronizeCalendarWrite({ ...write, data: { ...write.data, recurrence: 'RRULE:FREQ=MONTHLY;UNTIL=20270331T155959Z' } });
  expect(confirmed).toBe('');
  expect((await reminderStore.list()).map(job => job.occurrenceStart)).toEqual(['2027-01-31 09:00']);
  await reminderStore.materializeRecurringSeries?.('2027-03-30T00:00:00Z');
  const upcoming = (await reminderStore.list()).filter(job => !job.occurrenceExpired);
  expect(upcoming.map(job => job.occurrenceStart)).toEqual(['2027-03-31 09:00']);
});
