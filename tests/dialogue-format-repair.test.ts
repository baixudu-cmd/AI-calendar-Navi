// 使用本地模型替身核对一次格式重试、诊断脱敏和原有证据限制。
import { expect, it, vi } from 'vitest';
import { composeDialogueReply, type DialogueReplyInput } from '../src/dialogue/reply.js';

// 测试只读已提供的一天安排，回复引用真实投影编号。
function fixture(): DialogueReplyInput {
  return {
    presentation: 'wechat',
    request: '帮我看看今天的安排',
    now: '2026-12-11T09:00:00+08:00',
    timezone: 'Asia/Shanghai',
    actionTypes: ['review_agenda'],
    operations: [{ id: 'check-agenda', type: 'review_agenda', ok: true, calendarChanged: false, reply: '今天的安排' }],
    events: [{ id: 'remote-calendar-id', title: '项目评审', start: '2026-12-11 11:00', end: '2026-12-11 12:00' }],
    queries: [{
      query: { date: '2026-12-11' }, ok: true, complete: true, readAt: '2026-12-11T09:00:00+08:00',
      purpose: 'answer', eventIds: ['remote-calendar-id'],
    }],
    state: {}, writes: [], todos: [], fallbackReply: '今天的安排',
  };
}

// 替身与服务端使用相同的操作状态和事实引用。
function output(extra: Record<string, unknown> = {}): { content: string } {
  return { content: JSON.stringify({
    scope: 'scheduling',
    outcomeStates: [{ operationId: 'check-agenda', state: 'succeeded' }],
    paragraphs: [{ text: '项目评审要开一小时。', refs: ['event:1'] }],
    ...extra,
  }) };
}

it('格式损坏只修一次，第二次使用原事实，诊断不记录原回复', async () => {
  const trace = vi.fn();
  const claimFormatRepair = vi.fn(() => true);
  const transport = vi.fn<Parameters<typeof composeDialogueReply>[1]['transport']>()
    .mockResolvedValueOnce({ content: '这是有隐私的模型回复，不是 JSON' })
    .mockResolvedValueOnce(output());
  const result = await composeDialogueReply(fixture(), { model: 'local', transport, onTrace: trace, claimFormatRepair });
  expect(result.ok && result.reply).toContain('项目评审要开一小时');
  expect(transport).toHaveBeenCalledTimes(2);
  expect(transport.mock.calls[0][0].messages).toHaveLength(2);
  expect(transport.mock.calls[1][0].messages).toHaveLength(3);
  expect(claimFormatRepair).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[1][0].messages[1].content).toContain('有效的 JSON 对象');
  expect(transport.mock.calls[1][0].messages.at(-1)?.content).toBe(transport.mock.calls[0][0].messages.at(-1)?.content);
  expect(JSON.stringify(transport.mock.calls[1][0])).not.toContain('有隐私的模型回复');
  expect(trace).toHaveBeenCalledTimes(1);
  expect(trace).toHaveBeenCalledWith({ event: 'reply_parse_failed', code: 'invalid_json', attempt: 1, retrying: true });
});

it.each([
  [{ outcomeStates: [{ operationId: 'check-agenda', state: 'failed' }] }, 'outcome_mismatch'],
  [{ paragraphs: [{ text: '。', refs: ['event:999'] }] }, 'invalid_reference'],
  [{ paragraphs: [{ text: '复述 event:1', refs: ['event:1'] }] }, 'internal_reference'],
  [{ paragraphs: [{ text: '现在仍然有空。', refs: ['history:1'] }] }, 'historical_evidence'],
  [{ readRequest: { date: '2026-12-11', calendar: 'other' } }, 'invalid_read_request'],
  [{ readRequest: { date: '2026-12-11' } }, 'duplicate_read'],
  [{ operation: 'calendar.delete_event' }, 'unexpected_fields'],
])('证据或权限校验失败时不申请重试 %s', async (extra, code) => {
  const input = fixture();
  input.state.conversation_context = { version: 1, pending: [], partial: false, turns: [
    { id: 'past', text: '之前的安排', actionType: 'list_events', status: 'complete', facts: [], time: '2026-12-10T09:00:00+08:00' },
  ] };
  const trace = vi.fn();
  const claimFormatRepair = vi.fn(() => true);
  const transport = vi.fn(async () => output(extra));
  const result = await composeDialogueReply(input, { model: 'local', transport, onTrace: trace, claimFormatRepair });
  expect(result).toEqual({ ok: false });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(claimFormatRepair).not.toHaveBeenCalled();
  expect(trace).toHaveBeenCalledTimes(1);
  expect(trace).toHaveBeenCalledWith({ event: 'reply_parse_failed', code, attempt: 1, retrying: false });
});

it('第二次格式仍错，不继续消耗模型预算', async () => {
  const trace = vi.fn();
  const claimFormatRepair = vi.fn(() => true);
  const transport = vi.fn(async () => ({ content: 'null' }));
  expect(await composeDialogueReply(fixture(), { model: 'local', transport, onTrace: trace, claimFormatRepair })).toEqual({ ok: false });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(claimFormatRepair).toHaveBeenCalledTimes(1);
  expect(trace.mock.calls.map(([entry]) => entry)).toEqual([
    { event: 'reply_parse_failed', code: 'invalid_envelope', attempt: 1, retrying: true },
    { event: 'reply_parse_failed', code: 'invalid_envelope', attempt: 2, retrying: false },
  ]);
});

it('到期会结束原请求，忽略晚到的正文，也不再申请修复', async () => {
  const controller = new AbortController();
  const trace = vi.fn();
  const claimFormatRepair = vi.fn(() => true);
  const transport = vi.fn(() => new Promise<{ content: string }>(() => {}));
  const pending = composeDialogueReply(fixture(), { model: 'local', transport, onTrace: trace, claimFormatRepair, signal: controller.signal });
  controller.abort();
  expect(await pending).toEqual({ ok: false });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(claimFormatRepair).not.toHaveBeenCalled();
  expect(trace).toHaveBeenCalledTimes(1);
  expect(trace).toHaveBeenCalledWith({ event: 'reply_transport_failed', code: 'reply_deadline', attempt: 1 });
});

it('格式修复不能发起新的日历补查', async () => {
  const transport = vi.fn<Parameters<typeof composeDialogueReply>[1]['transport']>()
    .mockResolvedValueOnce({ content: '[]' })
    .mockResolvedValueOnce(output({ readRequest: { date: '2026-12-12' }, paragraphs: [] }));
  const result = await composeDialogueReply(fixture(), {
    model: 'local', transport, claimFormatRepair: () => true,
  });
  expect(result).toEqual({ ok: false });
  expect(transport).toHaveBeenCalledTimes(2);
});
