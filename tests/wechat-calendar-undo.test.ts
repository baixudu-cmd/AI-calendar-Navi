// 用合成日历验证微信撤回、确认和赶路提醒，不连接日历服务或发送微信。
import { describe, expect, it } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import type { CalendarAdapter } from '../src/calendar/action-executor.js';
import type { FeishuCalendarEvent } from '../src/calendar/feishu/types.js';
import type { CalendarAction } from '../src/contract/index.js';
import { createShortTermStateStore } from '../src/state/index.js';

const now = '2027-05-12T08:00:00+08:00', date = '2027-05-13';
const original = { id: 'fixture-a', title: '看道具', start: date + ' 10:00', end: date + ' 10:30', location: '东馆' };

// 合成日历保留供应商式的原编号和回执；测试可模拟外部改动和写入后断开。
function setup(initial: FeishuCalendarEvent[] = [original]) {
  let events = structuredClone(initial);
  let state = createShortTermStateStore();
  let sequence = 0, writes = 0, uncertain = false;
  const calendar: CalendarAdapter = {
    async listEvents(query) {
      const day = query.date ?? date;
      return { ok: true, complete: true, data: structuredClone(events.filter(event => event.start.startsWith(day))) };
    },
    async createEvent(draft) {
      const event = { id: 'new-' + sequence, title: draft.title, start: draft.date + ' ' + draft.startTime,
        end: (draft.endDate || draft.date) + ' ' + (draft.endTime || '13:00'), location: draft.location };
      events.push(event); writes += 1;
      return { ok: true, data: structuredClone(event) };
    },
    async updateEvent({ eventId, patch }) {
      const event = events.find(item => item.id === eventId);
      if (!event) return { ok: false, code: 'not_found', message: '不存在' };
      if (patch.startTime) event.start = (patch.date || date) + ' ' + patch.startTime;
      if (patch.endTime) event.end = (patch.endDate || patch.date || date) + ' ' + patch.endTime;
      if (patch.location !== undefined) event.location = patch.location;
      if (patch.title !== undefined) event.title = patch.title;
      if (patch.notes !== undefined) event.notes = patch.notes;
      writes += 1;
      if (uncertain) return { ok: false, code:'network_error', message:'丢失回执' };
      return { ok: true, data: structuredClone(event) };
    },
    async deleteEvent({ eventId }) {
      const prior = events.length;
      events = events.filter(event => event.id !== eventId);
      if (prior === events.length) return { ok: false, code: 'not_found', message:'不存在' };
      writes += 1;
      return { ok: true, data: { eventId } };
    },
  };
  return {
    async say(text: string, action: CalendarAction) {
      sequence += 1;
      return handleCalendarAgentRequest({ calendar, state, text, now, timezone:'Asia/Shanghai', messageId:'turn-'+sequence,
        presentation:'wechat', decisionClient:{ decide:async () => action }, saveInteractionState:async () => {} });
    },
    current: () => structuredClone(events),
    count: () => writes,
    restart() { state = createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot()))); },
    outsideChange() { events[0].location = '另一个地点'; },
    fillOriginalSlot() {
      events.push({ id:'fixture-b', title:'已约的午前会面', start:date + ' 10:00', end:date + ' 10:30' });
    },
    loseReceipt() { uncertain = true; },
  };
}

const undo = { type:'undo_calendar_write' } as const;
const edit = { type:'update_event', target:{kind:'event_query', title:original.title, date},
  patch:{date, startTime:'11:00', location:'西馆'} } as const;
const before = '明天十一点看道具，改到西馆';
const create = { type:'create_event', event:{ title:'看场地', date, startTime:'10:30', endTime:'11:00', location:'西馆' } } as const;

describe('微信撤回和赶路提醒', () => {
  it('重启后用上一步真实回执还原时间、时长和地点，避免重复撤回', async () => {
    const f = setup();
    expect((await f.say(before, edit)).ok).toBe(true);
    f.restart();
    const result = await f.say('刚才那步改回去', undo);
    expect(result.reply).toContain('时间改回');
    expect(result.reply).toContain('地点改回东馆');
    expect(f.current()).toEqual([original]);
    expect((await f.say('再撤一次', undo)).ok).toBe(false);
    expect(f.count()).toBe(2);
  });

  it('外部后来改过地点时保留现场，原时间出现冲突时也不恢复', async () => {
    const f = setup();
    await f.say(before, edit);
    f.outsideChange();
    expect((await f.say('撤回刚才那步', undo)).ok).toBe(false);
    expect(f.count()).toBe(1);
    expect(f.current()[0].location).toBe('另一个地点');

    const occupied = setup();
    await occupied.say(before, edit);
    occupied.fillOriginalSlot();
    const blocked = await occupied.say('撤回刚才那步', undo);
    expect(blocked.ok).toBe(false);
    expect(occupied.count()).toBe(1);
    expect(occupied.current()[0].start).toBe(date + ' 11:00');
  });

  it('撤回新建需二次确认，成功后原编号只删除一次', async () => {
    const f = setup();
    const created = await f.say('明天十点半在西馆看场地到十一点', create);
    expect(created.reply).toContain('中间没留赶路时间');
    const preview = await f.say('撤回新加的', undo);
    expect(preview.reply).toContain('确认删除');
    expect(f.count()).toBe(1);
    f.restart();
    const deleted = await f.say('确认删除', { type:'confirm_delete', confirmed:true });
    expect(deleted.reply).toContain('已撤回刚加的');
    expect(f.current()).toEqual([original]);
    expect(f.count()).toBe(2);
  });

  it('写入后丢了回执，不把撤回当作新写入重试', async () => {
    const f = setup();
    await f.say(before, edit);
    f.loseReceipt();
    await f.say('撤回刚才那步', undo);
    expect(f.count()).toBe(2);
    f.restart();
    await f.say('再撤一次', undo);
    expect(f.count()).toBe(2);
  });

  it('排期建议提示不同线下地点零间隔，并等待确认', async () => {
    const f = setup();
    const result = await f.say('明天十点半以后安排半小时去西馆看场地', {
      type:'propose_schedule', date, preferredStartTime:'10:30', optionCount:1,
      items:[{ title:'看场地', location:'西馆', durationMinutes:30 }],
    });
    expect(result.ok).toBe(true);
    expect(result.reply).toContain('中间没留赶路时间');
    expect(f.count()).toBe(0);
  });
});
