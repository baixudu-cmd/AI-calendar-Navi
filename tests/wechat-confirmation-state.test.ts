// 检查排期与改期能否接上自然语言，同时保留用户原话中的时间、编号和地点。
import { describe, expect, it } from 'vitest';
import { resolveScheduleConfirmation } from '../src/agent-api/schedule-flow.js';
import { resolveOrdinalUpdate } from '../src/agent-api/update-selection.js';
import type { CalendarAdapter } from '../src/calendar/action-executor.js';
import type { CalendarAction } from '../src/contract/index.js';
import { businessResolutionQuestion, contextCandidate } from '../src/state/business-resolution.js';
import { createShortTermStateStore } from '../src/state/index.js';

const now = '2026-12-11T09:00:00+08:00';
const date = '2026-12-12';
const first = { itemNumber: 1, title: '校样验收', date, startTime: '15:00', endTime: '15:45', durationMinutes: 45 };

// 用已展示的空档创建决策状态，直接核对确认产生的动作。
function schedule(twoOptions = false) {
  const options = [
    { optionNumber: 1, items: [first] },
    ...(twoOptions ? [{ optionNumber: 2, items: [{ ...first, startTime: '17:00', endTime: '17:45' }] }] : []),
  ];
  const state = createShortTermStateStore({ pending_schedule: { date, options,
    ...(!twoOptions ? { suggestedForClarification: 'ctx:venue-check' } : {}),
  } });
  const resolve = (sourceText: string, confirmed: boolean, optionNumber?: number) =>
    resolveScheduleConfirmation({
      action: { type: 'confirm_schedule', confirmed, optionNumber },
      state, sourceText, now, timezone: 'Asia/Shanghai', presentation: 'wechat',
    });
  return { resolve, state };
}

describe('排期确认', () => {
  it('接受普通同意，另一个钟点和假设仍交回询问', () => {
    const { resolve, state } = schedule();
    expect(resolve('嗯，你看着定就行', true)).toMatchObject({
      ok: true, action: { type: 'create_event', event: { startTime: '15:00' } },
    });
    expect(resolve('三点二十分吧', true).ok).toBe(false);
    expect(resolve('如果按这个安排呢？', true).ok).toBe(false);
    expect(resolve('我还是留着自己定', false)).toMatchObject({ ok: true, canceled: true });
    expect(state.snapshot().pending_schedule).toBeUndefined();
  });

  it('从自然回复中核对编号，拒绝模型选中另一个方案', () => {
    const { resolve } = schedule(true);
    expect(resolve('我和同事说过了，第二个方案合适，定下来吧', true, 2)).toMatchObject({
      ok: true, action: { type: 'create_event', event: { startTime: '17:00' } },
    });
    expect(resolve('第二个方案合适', true, 1).ok).toBe(false);
    expect(resolve('好，就这个', true, 1).ok).toBe(false);
  });
});

// 用原始展示记录和绝对期限建立改期候选，测试中任何额外日历访问都会报错。
function updateChoice() {
  const candidates = [
    { id: 'a', title: '展陈讨论', location: '西厅', start: date + ' 14:00', end: date + ' 14:30' },
    { id: 'b', title: '展陈讨论', location: '南厅', start: date + ' 15:00', end: date + ' 15:30' },
  ].map((event, index) => contextCandidate(event, index + 1)!);
  const resolution = { kind: 'target' as const, candidateRefs: candidates.map(candidate => candidate.ref) };
  const state = createShortTermStateStore({
    pending_resolution: { ...resolution, candidates, createdAt: now, expiresAt: Date.parse(now) + 600_000, shiftMinutes: 30 },
    conversation_context: { version: 1, partial: false, pending: [], turns: [
      { id: 'previous', text: '哪一场', actionType: 'clarify', status: 'complete', time: now, facts: [],
        assistantText: businessResolutionQuestion(resolution, candidates),
      },
    ] },
  });
  const unavailable = async () => { throw Error('候选选择无需调用日历'); };
  const calendar = { listEvents: unavailable, createEvent: unavailable, updateEvent: unavailable, deleteEvent: unavailable } satisfies CalendarAdapter;
  const select = (index: number, sourceText: string) => {
    const action: CalendarAction = { type: 'update_event', target: { kind: 'context_event', ref: candidates[index].ref },
      patch: {}, adjustment: { kind: 'shift', minutes: 30 },
    };
    return resolveOrdinalUpdate(action, { state, calendar, now, timezone: 'Asia/Shanghai' }, sourceText);
  };
  return { select, candidates };
}

describe('改期选择', () => {
  it('接受用地点或钟点说的是哪一场，继续使用原来要求的改动幅度', async () => {
    const { select, candidates } = updateChoice();
    for (const source of ['我指的是在南厅碰面的那次', '原来下午三点开的那场，刚才记岔了']) {
      await expect(select(1, source)).resolves.toMatchObject({
        action: { target: { ref: candidates[1].ref }, adjustment: { minutes: 30 } },
      });
    }
  });

  it('编号与模型引用冲突，或者用户仍在比较时，不产生写入动作', async () => {
    const { select } = updateChoice();
    await expect(select(0, '选第2场')).resolves.not.toHaveProperty('action');
    await expect(select(1, '如果改第二场呢？')).resolves.not.toHaveProperty('action');
  });
});
