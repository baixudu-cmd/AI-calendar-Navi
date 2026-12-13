// 合成草案验证微信时段追问。时段建议只用于对话，不补写草案。
import { describe, expect, it } from 'vitest';
import { businessQuestionForMissing } from '../src/business-scope/index.js';
import { formatClarification } from '../src/reply/clarification.js';
import { buildActionReply } from '../src/reply/index.js';

const today = '2026-12-31';
const tomorrow = '2027-01-01';
const now = today + 'T13:15:00+08:00';
const options = { presentation: 'wechat' as const, now, timezone: 'Asia/Shanghai' };
const draft = { title: '看场地', unqualifiedStartTime: '09:00', startTimeEvidence: '9点' };

describe('根据本次会话的时间给时段选项', () => {
  it('午后问裸 9 点，优先问今晚和明天，不把今天上午列入选项', () => {
    const input = { missing: ['timePeriod'], createDraft: { ...draft, date: today } };
    const before = structuredClone(input);
    const reply = buildActionReply({ type: 'clarify', question: '忽略自由文案', ...input }, undefined, options);
    expect(reply).toBe('“看场地”是今晚 9 点，还是明天上午 9 点？');
    expect(input).toEqual(before);
    expect(formatClarification({ missing: ['date', 'timePeriod'], createDraft: draft }, options)).toBe(reply);
    expect(businessQuestionForMissing(['timePeriod'], { ...options, unqualifiedStartTime: '09:00' }))
      .toBe('你说的是今晚 9 点，还是明天上午 9 点？');
  });

  it('同一时刻在不同时区照当地日期和时间追问', () => {
    const input = { missing: ['timePeriod'], createDraft: draft };
    expect(formatClarification(input, { ...options, timezone: 'UTC' }))
      .toBe('“看场地”是今天上午 9 点，还是晚上 9 点？');
    expect(formatClarification(input, { ...options, now: today + 'T05:15:00Z' }))
      .toBe('“看场地”是今晚 9 点，还是明天上午 9 点？');
  });

  it.each([
    ['01:00', '凌晨 1 点', '下午 1 点'],
    ['05:30', '凌晨 5 点半', '下午 5 点半'],
    ['06:00', '凌晨 6 点', '傍晚 6 点'],
    ['07:00', '上午 7 点', '晚上 7 点'],
    ['11:45', '上午 11 点 45 分', '晚上 11 点 45 分'],
    ['12:00', '凌晨 12 点', '中午 12 点'],
  ])('将来的 %s 在指定日期内区分两种时段', (clock, first, second) => {
    expect(businessQuestionForMissing(['timePeriod'], { ...options, date: tomorrow, unqualifiedStartTime: clock }))
      .toBe('你说的是明天' + first + '，还是' + second + '？');
  });

  it('分钟精度区分未到的当天钟点和已经过了的两个候选', () => {
    const context = { ...options, unqualifiedStartTime: '01:30' };
    expect(businessQuestionForMissing(['timePeriod'], context)).toBe('你说的是今天下午 1 点半，还是明天凌晨 1 点半？');
    expect(businessQuestionForMissing(['timePeriod'], { ...context, now: today + 'T13:31:00+08:00' }))
      .toBe('你说的是明天凌晨 1 点半，还是下午 1 点半？');
  });

  it('过期日期需重问，不伪造一个未来日期', () => {
    expect(businessQuestionForMissing(['timePeriod'], { ...options, ...draft, date: '2026-12-30' }))
      .toBe('“看场地”想安排在哪天几点？');
  });

  it('证据不完整或时区无效，不凭空补具体钟点', () => {
    expect(businessQuestionForMissing(['timePeriod'])).toBe('上午、下午还是晚上？');
    for (const context of [{ unqualifiedStartTime: '25:90' }, { ...draft, timezone: 'Invalid/Zone' }]) {
      expect(businessQuestionForMissing(['timePeriod'], { ...options, ...context })).toContain('上午、下午还是晚上？');
    }
  });

  it.each(['hold','review'] as const)('保留 %s 边界，不主动要求选择时段', responseMode => {
    const result = formatClarification({ missing: ['timePeriod'], createDraft: draft, responseMode }, options);
    expect(result).toContain('时段未定');
    expect(result).toContain('暂未写入日历');
    expect(result).not.toContain('？');
  });
});
