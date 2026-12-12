// 用已结构化的模型选择验证草案在微信入口不被前面的提议时间覆盖。
import { expect, it } from 'vitest';
import { handleCalendarAgentRequest } from '../src/agent-api/index.js';
import type { CalendarAction } from '../src/contract/index.js';
import { createShortTermStateStore } from '../src/state/index.js';

const date = '2026-12-17';
const draft = { title: '看样', date, location: '展厅', startTime: '16:30', startTimeEvidence: '四点半' };

async function conversation(image: boolean, settled: boolean) {
  const state = createShortTermStateStore();
  let writes = 0;
  const refuse = async (): Promise<never> => { writes++; throw Error('未授权'); };
  const text = '左：明天下午三点看样吗？\n右：三点不行，四点半呢？\n左：' +
    (settled ? '可以，展厅见。' : '也不方便，晚些再定。');
  const action: CalendarAction = settled
    ? image ? { type: 'create_event', event: draft }
      : { type: 'clarify', question: '要加进日历吗？', missing: ['confirmed'], responseMode: 'review', createDraft: draft }
    : { type: 'clarify', question: '几点看样？', missing: ['startTime'], responseMode: 'ask', createDraft: { title: draft.title, date } };
  const result = await handleCalendarAgentRequest({
    text, presentation: 'wechat', imagePreviewOnly: image, now: '2026-12-16T09:00:00+08:00',
    timezone: 'Asia/Shanghai', state, messageId: 'isolated', decisionClient: { decide: async () => action },
    calendar: { listEvents: async () => ({ ok: true, complete: true, data: [] }),
      createEvent: refuse, updateEvent: refuse, deleteEvent: refuse },
  });
  expect(writes).toBe(0);
  return { result, snapshot: state.snapshot() };
}

it.each([true, false])('只保留最后敲定的时间地点，图片模式 %s', async image => {
  const { result, snapshot } = await conversation(image, true);
  expect(result.reply).toContain('16:30');
  expect(result.reply).toContain('展厅');
  expect(result.reply).not.toContain('15:00');
  if (image) expect(snapshot.pending_image_draft).toMatchObject({ items: [{ startTime: '16:30' }] });
  else expect(snapshot.pending_clarification?.createDraft?.startTime).toBe('16:30');
});

it.each([true, false])('没有谈妥时不保留候选时间或建议其他档期，图片模式 %s', async image => {
  const { result, snapshot } = await conversation(image, false);
  expect(result.reply).toContain('？');
  expect(snapshot.pending_schedule).toBeUndefined();
  expect(snapshot.pending_image_draft).toBeUndefined();
  expect(snapshot.pending_clarification?.createDraft?.startTime).toBeUndefined();
});
