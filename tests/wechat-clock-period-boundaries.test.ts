// 用相同的合成时刻验证原话、数字等价证据和上一轮已查日期的时段。
import { describe, expect, it } from 'vitest';
import { hasStartTimeEvidence } from '../src/tool-contract/time-evidence.js';
import { preparePeriodContext } from '../src/state/period-context.js';
import { validateToolCall } from '../src/tool-contract/index.js';

function check(period: string, clock: string, startTime: string, evidence = period + clock) {
  return hasStartTimeEvidence({ startTime, startTimeEvidence: evidence }, '明天' + period + clock + '开会');
}

function afterQuery(period: string, clock: string, startTime: string, end?: { clock: string; time: string }) {
  const date = '2026-12-15';
  const args = {
    title: '资料核对', date, startTime, startTimeEvidence: clock, periodContextId: 'previous',
    ...(end ? { endTime: end.time } : {}),
  };
  const prepared = preparePeriodContext(args, {
    text: clock + (end ? '到' + end.clock : '') + '整理资料',
    state: {
      conversation_context: {
        version: 1, pending: [], partial: false,
        turns: [{
          id: 'previous', text: '明天' + period + '有什么安排？',
          actionType: 'list_events', status: 'complete', facts: [],
          queries: [{
            query: { date }, ok: true, complete: true, eventIds: [],
            readAt: '2026-12-14T08:00:00+08:00', purpose: 'answer', source: 'calendar',
          }],
        }],
      },
    },
  });
  return validateToolCall({ toolName: 'calendar.create_event', arguments: prepared.arguments },
    { sourceText: prepared.sourceText });
}

describe('明确时段和本条分钟证据', () => {
  it.each([
    ['下午', '十二点', '12:00'], ['下午', '七点半', '19:30'], ['下午', '十一点五十九分', '23:59'],
    ['夜里', '零点', '00:00'], ['夜里', '五点半', '05:30'], ['夜里', '七点', '19:00'],
    ['深夜', '两点一刻', '02:15'], ['深夜', '十一点零五分', '23:05'],
    ['傍晚', '5点半', '17:30'], ['傍晚', '八点三刻', '20:45'],
    ['晚上', '五点半', '17:30'], ['晚', '五点', '17:00'], ['晚', '11:25', '23:25'],
    ['凌晨', '十二点', '00:00'], ['深夜', '十二点一刻', '00:15'], ['夜里', '12点半', '00:30'],
    ['上午', '十二点半', '12:30'], ['晚上', '十二点半', '00:30'],
  ])('%s%s 只接受同一时刻 %s', (period, clock, time) => {
    for (const evidence of [period + clock, clock, time]) {
      expect(check(period, clock, time, evidence), evidence).toBe(true);
    }
    const wrongMinute = time.slice(0, 3) + (time.endsWith('00') ? '01' : '00');
    expect(check(period, clock, wrongMinute)).toBe(false);
    expect(afterQuery(period, clock, time).ok).toBe(true);
    expect(() => afterQuery(period, clock, wrongMinute)).toThrow();
  });

  it.each([
    ['下午', '十一点', '11:00'], ['下午', '零点', '00:00'],
    ['夜里', '六点', '06:00'], ['夜里', '六点半', '18:30'], ['夜里', '十点', '10:00'],
    ['深夜', '六点一刻', '06:15'], ['深夜', '五点', '17:00'], ['深夜', '九点', '09:00'],
    ['傍晚', '四点半', '16:30'], ['傍晚', '九点', '21:00'], ['傍晚', '七点', '07:00'],
    ['晚上', '四点', '16:00'], ['晚', '四点半', '16:30'], ['晚上', '十二点', '12:00'],
    ['上午', '十二点', '00:00'],
  ])('%s%s 不能被解释成 %s', (period, clock, time) => {
    expect(check(period, clock, time)).toBe(false);
    expect(check(period, clock, time, clock)).toBe(false);
    expect(check(period, clock, time, time)).toBe(false);
    expect(() => afterQuery(period, clock, time)).toThrow();
  });

  it.each([
    ['12点\n凌晨', '00:00'], ['十二点半\n晚上', '00:30'], ['十二点半\n上午', '12:30'],
    ['九点\n不是上午，是晚上', '21:00'], ['九点\n不是晚上，是上午', '09:00'],
  ])('续接时只用肯定的时段换算 %s', (evidence, startTime) => {
    expect(hasStartTimeEvidence({ startTime, startTimeEvidence: evidence }, evidence)).toBe(true);
  });

  it.each(['九点\n不是上午', '九点\n不是傍晚', '九点\n不是今晚', '九点\n不是深夜'])(
    '只否认时段不能自动选上午或晚上 %s', evidence => {
      for (const startTime of ['09:00', '21:00'])
        expect(hasStartTimeEvidence({ startTime, startTimeEvidence: evidence }, evidence)).toBe(false);
    },
  );

  it('上一轮否定的时段不能用于本轮补时间', () => {
    expect(() => afterQuery('不是上午', '九点', '09:00')).toThrow();
    expect(() => afterQuery('不是今晚', '九点', '21:00')).toThrow();
    expect(check('不是今晚', '九点', '21:00', '九点')).toBe(false);
  });

  it('不能把傍晚截成晚，也不能把排期上限当开始时刻', () => {
    expect(check('傍晚', '九点', '21:00', '晚九点')).toBe(false);
    expect(check('最晚夜里', '七点', '19:00', '夜里七点')).toBe(false);
    expect(check('最早傍晚', '五点半', '17:30', '傍晚五点半')).toBe(false);
  });

  it('保留整个证据内已给出的时段，不能跨事项借时段', () => {
    const source = '深夜九点开会，十点半写材料';
    expect(hasStartTimeEvidence({ startTime: '22:30', startTimeEvidence: source }, source)).toBe(true);
    expect(hasStartTimeEvidence({ startTime: '22:30', startTimeEvidence: '十点半' }, source)).toBe(false);
  });

  it('跨轮起止都必须满足上一轮时段和本轮分钟', () => {
    expect(afterQuery('傍晚', '七点半', '19:30', { clock: '八点一刻', time: '20:15' }).ok).toBe(true);
    expect(() => afterQuery('傍晚', '七点半', '19:30', { clock: '九点', time: '21:00' })).toThrow();
    expect(() => afterQuery('夜里', '七点半', '19:30', { clock: '八点一刻', time: '20:30' })).toThrow();
  });
});
