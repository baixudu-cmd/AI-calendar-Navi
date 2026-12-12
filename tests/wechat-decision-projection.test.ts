// 只用合成会话对照微信投影与独立入口，不触发日历调用或消息发送。
import { describe, expect, it } from 'vitest';
import {
  buildModelDecisionContext, buildWechatDecisionContext, numberWechatTodos,
} from '../src/decision/model/prompt.js';
import type { ShortTermState } from '../src/state/index.js';

const now = '2027-02-10T11:00:00+08:00';
const date = '2027-02-11';
const event = { title: '方案复盘', date, startTime: '14:00' };

// 固定时区和日期，不依赖测试机时间。
function request(state: ShortTermState) {
  return { state, now, text: '就按这个来', timezone: 'Asia/Shanghai' };
}

describe('微信决策上下文', () => {
  it('新收事项不能替代上次展示后消失的号码，详细读取和首轮看到的编号一致', () => {
    const notes = '这段详细信息按需读取。'.repeat(100);
    const old = { seedId: 'seed_old', title: '校样', notes, preferredWindow: 'afternoon' as const };
    const added = { seedId: 'seed_added', title: '回访', reminderAt: date + ' 08:10', sourceText: notes };
    const parked = { seedId: 'seed_parked', title: '调研', status: 'shelved' as const, notes };
    const items = [added, old, parked];
    const input = request({
      seed_items: [added, old], pending_todo_seed_items: [old], pending_reminder_seed_items: [added],
      shelved_seed_items: [parked], todo_list_view: { ids: ['seed_gone', old.seedId], shownAt: now },
      active_todo: { seedId: old.seedId, title: old.title, recordedAt: now },
    });
    const before = structuredClone(input);
    const details = numberWechatTodos(items, input);
    const full = buildModelDecisionContext(input);
    const hot = buildWechatDecisionContext(input);
    expect(details[0]).toEqual({ ...old, itemNumber: 2 });
    expect(details[1]).toEqual(added);
    expect(details[2]).toEqual(parked);
    expect(hot.state.seed_items?.[0]).toMatchObject({ seedId: old.seedId, itemNumber: 2, preferredWindow: 'afternoon' });
    expect(hot.state.seed_items?.[1]).not.toHaveProperty('itemNumber');
    expect(hot.state.todo_list_view).toEqual(input.state.todo_list_view);
    expect(hot.state.active_todo).toEqual(full.state.active_todo);
    expect(JSON.stringify(hot)).not.toContain(notes);
    expect(hot.state).not.toHaveProperty('pending_todo_seed_items');
    expect(full.state.pending_todo_seed_items).toEqual([old]);
    expect(Buffer.byteLength(JSON.stringify(hot))).toBeLessThan(Buffer.byteLength(JSON.stringify(full)) / 2);
    expect(input).toEqual(before);
  });

  it('没有展示记录时复用微信排序，保留全部活跃待办和截止时间', () => {
    const unsorted = Array.from({ length: 12 }, (_, i) => ({
      seedId: 'seed_' + i, title: '事项' + i, deadline: '2027-02-' + (25 - i),
    }));
    const input = request({ seed_items: unsorted });
    const items = buildWechatDecisionContext(input).state.seed_items;
    expect(items).toEqual([...unsorted].reverse().map((item, index) => ({ ...item, itemNumber: index + 1 })));
    expect(items).toEqual(numberWechatTodos(unsorted, input));
  });

  it('保留删除范围、冲突备选、图片场次和晚报习惯的原预览与确认引用', () => {
    const input = request({
      pending_delete: {
        source: 'event_query', title: '两场待删', eventIds: ['A', 'B'], requireSelection: true,
        items: [{ ...event, eventId: 'A' }, { ...event, eventId: 'B', startTime: '16:00' }],
      },
      pending_conflict: {
        action: { type: 'create_event', event }, conflicts: [{ title: '占用', start: date + ' 14:00' }],
        alternatives: [{ startTime: '15:15', endTime: '16:15' }], continuationId: 'continue',
      },
      pending_image_draft: {
        previewId: 'preview', previewedAt: now, items: [event, { ...event, startTime: '15:00' }],
      },
      pending_memory: {
        id: 'memory-planning-afternoon', operation: 'save', createdAt: now, expiresAt: Date.parse(now) + 60_000,
        memory: { kind: 'time_window', window: 'afternoon', mode: 'prefer', scope: 'planning' },
      },
    });
    const hot = buildWechatDecisionContext(input);
    expect(hot.state).toMatchObject(input.state);
    expect(hot.confirmationCandidates).toEqual(buildModelDecisionContext(input).confirmationCandidates);
    expect(hot.confirmationCandidates.map(item => item.kind)).toEqual(['memory', 'delete', 'conflict', 'image']);
    const later = buildWechatDecisionContext({ ...input, now: '2027-02-10T12:00:00+08:00' });
    expect(later.state.pending_image_draft).toBeUndefined();
    expect(later.confirmationCandidates.map(item => item.kind)).toEqual(['delete', 'conflict']);
  });

  it('只有唯一重复的追问改用续接编号，待补原话与钟点证据仍在', () => {
    const draft = { ...event, startTimeEvidence: '下午两点' };
    const pending = {
      id: 'pending-1', missing: ['confirmed'], question: '要加进去吗？', draft,
      sourceText: '明天下午两点方案复盘，先看看', timeEvidence: '下午两点',
    };
    const input = request({
      conversation_context: { version: 1, turns: [], partial: false, pending: [pending] },
      pending_clarification: { question: pending.question, missing: pending.missing, createDraft: draft },
    });
    expect(buildWechatDecisionContext(input).state.pending_clarification).toEqual({ continuationId: pending.id });
    expect(buildWechatDecisionContext(input).conversation.pending).toEqual([pending]);
    input.state.conversation_context?.pending.push({ ...pending, id: 'pending-2' });
    expect(buildWechatDecisionContext(input).state.pending_clarification).toEqual(input.state.pending_clarification);
  });

  it('同一日程只保留展示号和引用，日期发生变化后仍看得到旧的展示内容', () => {
    const item = { ...event, eventId: 'entry', itemNumber: 3 };
    const input = request({
      recent_event_items: [item], briefing_items: [{ ...item, date: '2027-02-09' }],
      last_event: { ...event, eventId: item.eventId, reminderContext: true },
    });
    const hot = buildWechatDecisionContext(input);
    expect(hot.state.recent_event_items).toEqual([{ itemNumber: item.itemNumber, ref: hot.eventCandidates[0].ref }]);
    expect(hot.state.briefing_items).toEqual(input.state.briefing_items);
    expect(hot.state.last_event).toEqual(input.state.last_event);
  });

  it('只把未完成回执的恢复编号和进度交给模型，写前快照、备注及重复消息号留在服务端', () => {
    const receipt = { id: 'open', messageId: 'private-key', completedCount: 0, operationCount: 1, createdAt: now };
    const input = request({ turn_receipts: [
      { ...receipt, id: 'done', status: 'complete', completedCount: 1 },
      { ...receipt, status: 'uncertain', continuationId: 'continue', createRecovery: {
        baselineIds: ['private-before'], items: [{ event: { ...event, notes: 'private-notes' }, attempted: true }],
      } },
    ] });
    const hot = buildWechatDecisionContext(input);
    expect(hot.state.turn_receipts).toEqual([{
      id: 'open', status: 'uncertain', completedCount: 0, operationCount: 1, continuationId: 'continue', createdAt: now,
    }]);
    expect(hot.pendingWriteChecks.items[0].items[0]).toEqual({ ...event, attempted: true, confirmed: false });
    expect(hot.pendingWriteChecks.authorityForWrites).toBe(false);
    expect(JSON.stringify(hot)).not.toContain('private-');
    expect(buildModelDecisionContext(input).state.turn_receipts).toHaveLength(2);
  });
});
