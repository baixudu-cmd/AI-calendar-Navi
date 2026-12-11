// 基础新建和删除生命周期：全部使用隔离内存日历，核对确认门禁、真实变更和失败回执。
import { describe, it, expect } from "vitest";
import { handleCalendarAgentRequest } from "../src/agent-api/index.js";
import { executeDeleteConfirmation } from "../src/agent-api/delete-flow.js";
import { createShortTermStateStore, type PendingDeleteState } from "../src/state/index.js";
import { bindConfirmationCall, confirmationContext } from "../src/state/confirmation-context.js";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import type { CalendarAction } from "../src/contract/index.js";

const day = "2026-11-02", now = "2026-10-31T08:00:00+08:00";
const first = { id: "event_one", title: "第一场", start: day + " 09:00", end: day + " 10:00" };
const second = { id: "event_two", title: "第二场", start: day + " 11:00", end: day + " 12:00" };

// 删除确实从内存数组移除，不能让只返回成功的替身掩盖读回错误。
function fixture(initial = [] as typeof first[]) {
  const events = structuredClone(initial), deleted: string[] = [];
  const state = createShortTermStateStore();
  let creates = 0, sequence = 0;
  const calendar: any = {
    createEvent: async (event: any) => { creates++; const result = { id: "created_" + creates, title: event.title, start: event.date + " " + event.startTime, end: (event.endDate || event.date) + " " + event.endTime }; events.push(result); return { ok: true, data: structuredClone(result) }; },
    listEvents: async () => ({ ok: true, data: structuredClone(events) }),
    updateEvent: async () => { throw Error("本用例不允许修改"); },
    deleteEvent: async ({ eventId }: { eventId: string }) => { deleted.push(eventId); const index = events.findIndex(item => item.id === eventId); if (index >= 0) events.splice(index, 1); return { ok: true, data: { eventId } }; },
  };
  return { state, calendar, events, deleted, get creates() { return creates; }, request: (action: CalendarAction, text: string) => handleCalendarAgentRequest({ state, calendar, text, requestId: "basic_" + (++sequence), now, timezone: "Asia/Shanghai", decisionClient: { decide: async () => action } }) };
}

describe("基础日历生命周期", () => {
  it("新建后先请求删除，查询保留确认，确认后才删除并报告真实变化", async () => {
    const f = fixture();
    const created = await f.request({ type: "create_event", event: { title: "合成会议", date: day, startTime: "14:00", endTime: "15:00" } }, "下周一14点合成会议，15点结束");
    expect(created).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.creates).toBe(1);
    expect((await f.request({ type: "request_delete_event", target: { kind: "last_event", eventId:"created_1" } }, "删除刚才那场")).ok).toBe(true);
    expect(f.deleted).toEqual([]);
    const pending = f.state.snapshot().pending_delete;
    await f.request({ type: "list_events", date: day }, "先查一下那天");
    expect(f.state.snapshot().pending_delete).toEqual(pending);
    const result = await f.request({ type: "confirm_delete", confirmed: true }, "确认删除");
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.deleted).toEqual(["created_1"]);
    expect(f.events).toEqual([]);
    expect(f.state.snapshot().pending_delete).toBeUndefined();
    expect(f.state.snapshot().last_event).toBeUndefined();
  });

  it("用户取消删除时不写日历，也不报告日历已改变", async () => {
    const f = fixture([first]);
    f.state.update({ pending_delete: { eventId: first.id, title: first.title, source: "last_event" } });
    const result = await executeDeleteConfirmation(false, f.state, f.calendar, undefined);
    expect(result.ok).toBe(true);
    expect(result.calendarChanged).not.toBe(true);
    expect(f.deleted).toEqual([]);
    expect(f.events).toEqual([first]);
    expect(f.state.snapshot().pending_delete).toBeUndefined();
  });

  it.each([
    { label: "单项", pending: { eventId: first.id, title: first.title, source: "last_event" }, selection: [], expected: [first.id] },
    { label: "整批", pending: { title: "两场", source: "date_query", date: day, eventIds: [first.id, second.id], items: [{ eventId: first.id, title: first.title }, { eventId: second.id, title: second.title }] }, selection: [], expected: [first.id, second.id] },
    { label: "选中批项", pending: { title: "两场", source: "date_query", date: day, eventIds: [first.id, second.id], items: [{ eventId: first.id, title: first.title }, { eventId: second.id, title: second.title }] }, selection: [2], expected: [second.id] },
  ])("$label删除成功返回变更事实，并仅移除实际目标", async ({ pending, selection, expected }) => {
    const f = fixture([first, second]);
    f.state.update({ pending_delete: pending as PendingDeleteState });
    const result = await executeDeleteConfirmation(true, f.state, f.calendar, undefined, selection);
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.deleted).toEqual(expected);
    expect(f.events.map(item => item.id)).toEqual([first.id, second.id].filter(id => !expected.includes(id)));
  });

  it("没有待确认对象时不能执行删除", async () => {
    const f = fixture([first]);
    const result = await executeDeleteConfirmation(true, f.state, f.calendar, undefined);
    expect(result.ok).toBe(false);
    expect(result.calendarChanged).not.toBe(true);
    expect(f.deleted).toEqual([]);
  });

  it("删除明确失败时不冒充成功，保留原确认和真实日程", async () => {
    const f = fixture([first]);
    f.state.update({ pending_delete: { eventId: first.id, title: first.title, source: "last_event" } });
    const calendar = { ...f.calendar, deleteEvent: async () => ({ ok: false, code: "api_error", message: "明确拒绝删除" }) };
    const result = await executeDeleteConfirmation(true, f.state, calendar, undefined);
    expect(result.ok).toBe(false);
    expect(result.calendarChanged).not.toBe(true);
    expect(f.state.snapshot().pending_delete).toBeDefined();
    expect(f.events).toEqual([first]);
  });

  it("多种确认并存时不能用无指向确认消费删除，旧引用也不能套用新对象", () => {
    const f = fixture();
    f.state.update({ pending_delete: { eventId: first.id, title: first.title, source: "last_event" }, pending_schedule: { date: day, options: [{ optionNumber: 1, items: [{ itemNumber: 1, title: "未确认推荐", date: day, startTime: "14:00", endTime: "15:00", durationMinutes: 60 }] }] } });
    expect(() => bindConfirmationCall({ toolName: "calendar.confirm_delete", arguments: { confirmed: true } }, f.state.snapshot())).toThrow();
    const ref = confirmationContext(f.state.snapshot()).find(item => item.kind === "delete")!.ref;
    expect(bindConfirmationCall({ toolName: "calendar.confirm_delete", arguments: { confirmed: true, confirmationRef: ref } }, f.state.snapshot())).toMatchObject({ toolName: "calendar.confirm_delete", arguments: { confirmed: true } });
    f.state.update({ pending_delete: { eventId: second.id, title: second.title, source: "last_event" } });
    expect(() => bindConfirmationCall({ toolName: "calendar.confirm_delete", arguments: { confirmed: true, confirmationRef: ref } }, f.state.snapshot())).toThrow();
    expect(f.deleted).toEqual([]);
  });
});

describe("创建结果与稳定消息去重", () => {
  it.each(["network_error", "invalid_response", "throw"] as const)("供应商已调用后%s按未知结果保留防重放，重启不再创建", async code => {
    const state = createShortTermStateStore();
    let creates = 0, saved: any, decisions = 0;
    const action: CalendarAction = { type: "create_event", event: { title: "结果未知事项", date: day, startTime: "14:00", endTime: "15:00" } };
    const calendar: any = { listEvents: async () => ({ ok: true, data: [] }), createEvent: async () => { creates++; if (code === "throw") throw Error("合成传输中断"); return { ok: false, code, message: "合成回执未确认" }; } };
    const save = async () => { saved = structuredClone(state.snapshot()); };
    const route = createControlledShadowRoute({ expectedSecret: "fixture", state, calendar, now, saveInteractionState: save, decisionClient: { decide: async () => { decisions++; return action; } } });
    const result = await route({ secret: "fixture", messageId: "unknown_" + code, text: "下周一14点结果未知事项，15点结束" });
    expect(result).toMatchObject({ ok: false, calendarChanged: true });
    expect(result.reply).toMatch(/核对|确认/);
    expect(creates).toBe(1);
    const restored = createShortTermStateStore(saved);
    const reopened = createControlledShadowRoute({ expectedSecret: "fixture", state: restored, calendar, now, saveInteractionState: async () => {}, decisionClient: { decide: async () => { decisions++; return action; } } });
    expect((await reopened({ secret: "fixture", messageId: "unknown_" + code, text: "原消息重投" })).actionType).toBe("rejected");
    expect(creates).toBe(1);
    expect(decisions).toBe(1);
  });

  it.each(["returned", "throw"])("冲突校验%s失败时没有调用创建，也不误报可能写入", async mode => {
    const state = createShortTermStateStore();
    let creates = 0;
    const result = await handleCalendarAgentRequest({ state, now, text: "下周一14点合成会议，15点结束", messageId: "validation_" + mode, decisionClient: { decide: async () => ({ type: "create_event", event: { title: "合成会议", date: day, startTime: "14:00", endTime: "15:00" } }) }, calendar: { listEvents: async () => { if (mode === "throw") throw Error("读取失败"); return { ok: false, code: "network_error", message: "读取失败" }; }, createEvent: async () => { creates++; throw Error("不应执行"); } } as any });
    expect(result.ok).toBe(false);
    expect(result.calendarChanged).not.toBe(true);
    expect(creates).toBe(0);
    expect(state.snapshot().turn_receipts).toBeUndefined();
  });

  it("成功创建在保存前已记住消息，重启后不能再次创建", async () => {
    const state = createShortTermStateStore(), seenMessageIds = new Set<string>();
    let saved: any, sawSeenAtSave = false, writes = 0;
    const action = { type: "create_event", event: { title: "成功事项", date: day, startTime: "14:00", endTime: "15:00" } };
    const calendar: any = { listEvents: async () => ({ ok: true, data: [] }), createEvent: async () => { writes++; return { ok: true, data: { id: "new_one", title: "成功事项", start: day + " 14:00", end: day + " 15:00" } }; } };
    const route = createControlledShadowRoute({ expectedSecret: "fixture", state, calendar, now, seenMessageIds, saveInteractionState: async () => { saved = structuredClone(state.snapshot()); if (writes) sawSeenAtSave = seenMessageIds.has("success_message"); }, decisionClient: { decide: async () => action } });
    expect((await route({ secret: "fixture", messageId: "success_message", text: "下周一14点成功事项，15点结束" })).ok).toBe(true);
    expect(sawSeenAtSave).toBe(true);
    const reopened = createControlledShadowRoute({ expectedSecret: "fixture", state: createShortTermStateStore(saved), calendar, now, decisionClient: { decide: async () => action } });
    expect((await reopened({ secret: "fixture", messageId: "success_message", text: "原消息重投" })).actionType).toBe("rejected");
    expect(writes).toBe(1);
  });

  it("写前状态保存失败时不调用供应商", async () => {
    let writes = 0;
    const state = createShortTermStateStore();
    const route = createControlledShadowRoute({ expectedSecret: "fixture", state, now, saveInteractionState: async () => { throw Error("合成保存失败"); }, decisionClient: { decide: async () => ({ type: "create_event", event: { title: "合成事项", date: day, startTime: "14:00", endTime: "15:00" } }) }, calendar: { listEvents: async () => ({ ok: true, data: [] }), createEvent: async () => { writes++; throw Error("不应执行"); } } as any });
    const result = await route({ secret: "fixture", messageId: "save_failure", text: "下周一14点合成事项，15点结束" });
    expect(result.ok).toBe(false);
    expect(result.calendarChanged).not.toBe(true);
    expect(writes).toBe(0);
  });

  it.each(["network_error", "invalid_response", "throw"] as const)("冲突确认实际调用创建后%s不能继续消费同一旧确认", async code => {
    const state = createShortTermStateStore({ pending_conflict: { action: { type: "create_event", event: { title: "冲突事项", date: day, startTime: "14:00", endTime: "15:00" } }, conflicts: [{ title: "原占用", start: day + " 14:00" }] } });
    let creates = 0;
    const route = createControlledShadowRoute({ expectedSecret: "fixture", state, now, saveInteractionState: async () => {}, decisionClient: { decide: async () => ({ type: "confirm_create", confirmed: true }) }, calendar: { listEvents: async () => ({ ok: true, data: [] }), createEvent: async () => { creates++; if (code === "throw") throw Error("合成回执中断"); return { ok: false, code, message: "合成结果未知" }; } } as any });
    const result = await route({ secret: "fixture", messageId: "confirm_unknown_" + code, text: "确认继续创建" });
    expect(result).toMatchObject({ ok: false, calendarChanged: true });
    expect(state.snapshot().pending_conflict).toBeUndefined();
    expect((await route({ secret: "fixture", messageId: "new_confirm_" + code, text: "再确认一次" })).ok).toBe(false);
    expect(creates).toBe(1);
  });

  it("供应商明确拒绝且没有创建时可以重试同消息，不留下未知回执", async () => {
    const state = createShortTermStateStore();
    let calls = 0;
    const action = { type: "create_event", event: { title: "明确失败事项", date: day, startTime: "14:00", endTime: "15:00" } };
    const route = createControlledShadowRoute({ expectedSecret: "fixture", state, now, saveInteractionState: async () => {}, decisionClient: { decide: async () => action }, calendar: { listEvents: async () => ({ ok: true, data: [] }), createEvent: async () => { calls++; return calls === 1 ? { ok: false, code: "api_error", message: "明确拒绝，未创建" } : { ok: true, data: { id: "new_after_rejection", title: "明确失败事项", start: day + " 14:00", end: day + " 15:00" } }; } } as any });
    const firstResult = await route({ secret: "fixture", messageId: "retry_known_failure", text: "下周一14点明确失败事项，15点结束" });
    expect(firstResult.ok).toBe(false);
    expect(firstResult.calendarChanged).not.toBe(true);
    expect(state.snapshot().turn_receipts).toBeUndefined();
    expect((await route({ secret: "fixture", messageId: "retry_known_failure", text: "下周一14点明确失败事项，15点结束" })).ok).toBe(true);
    expect(calls).toBe(2);
  });
});
