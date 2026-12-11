// 写入可靠性回归：使用内存日历验证并发、确认状态和后续同步失败，不访问真实日程。
import { describe, expect, it, vi } from "vitest";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { handleCalendarAgentRequest } from "../src/agent-api/index.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";
import { createMemorySeedLiteStore } from "../src/seed-lite/index.js";
import { createShortTermStateStore, type PendingScheduleState } from "../src/state/index.js";
import { createMemoryWechatReminderStore } from "../src/wechat-reminder/index.js";

// 提供不访问外部服务的日历依赖。
function calendar(): CalendarAdapter {
  return {
    createEvent: vi.fn(async (event) => ({ ok: true as const, data: { id: "evt_1", title: event.title, start: `${event.date} ${event.startTime}` } })),
    listEvents: vi.fn(async () => ({ ok: true as const, data: [] })),
    updateEvent: vi.fn(async () => ({ ok: false as const, code: "api_error" as const, message: "未使用" })),
    deleteEvent: vi.fn(async ({ eventId }) => ({ ok: true as const, data: { eventId } })),
  };
}

// 固定候选及来源，方便核对失败前后的状态。
function pending(): PendingScheduleState {
  return { date: "2026-09-12", options: [{ optionNumber: 1, items: [{ itemNumber: 1, title: "看材料", date: "2026-09-12", startTime: "14:00", endTime: "15:00", durationMinutes: 60, sourceIds: ["seed_1"] }] }] };
}

describe("写入可靠性", () => {
  it("批量删除部分成功时清理已删除提醒并保留失败事实", async () => {
    const state = createShortTermStateStore({ pending_delete: { source: "date_query", title: "两项", date: "2026-09-12", eventIds: ["evt_1", "evt_2"], items: [{ eventId: "evt_1", title: "看材料" }, { eventId: "evt_2", title: "客户电话" }] } });
    const adapter = calendar();
    adapter.deleteEvent = vi.fn(async ({ eventId }) => eventId === "evt_1" ? { ok: true as const, data: { eventId } } : { ok: false as const, code: "api_error" as const, message: "暂不可用" });
    const reminderStore = createMemoryWechatReminderStore();
    const cancel = vi.spyOn(reminderStore, "cancelForEvents");
    const result = await handleCalendarAgentRequest({ text: "确认删除", state, calendar: adapter, wechatReminderStore: reminderStore, decisionClient: { decide: async () => ({ type: "confirm_delete", confirmed: true }) } });
    expect(result).toMatchObject({ ok: false, calendarChanged: true });
    expect(result.reply).toContain("已删除 1 个日程");
    expect(result.reply).toContain("其余删除未完成");
    expect(cancel).toHaveBeenCalledWith(["evt_1"]);
    expect(state.snapshot().pending_delete).toBeUndefined();
  });

  it("真正缺少时间时不再调用第二个模型补猜时间", async () => {
    const repair = vi.fn(async () => ({ ok: true as const, draft: { title: "看材料", date: "2026-09-12", startTime: "14:00" } }));
    const adapter = calendar();
    const result = await handleCalendarAgentRequest({ text: "明天看材料", state: createShortTermStateStore(), calendar: adapter, clarifyEventDraftRepairer: repair, decisionClient: { decide: async () => ({ type: "clarify", question: "几点开始？", missing: ["startTime"], createDraft: { title: "看材料", date: "2026-09-12" } }) } });
    expect(result.actionType).toBe("clarify");
    expect(repair).not.toHaveBeenCalled();
    expect(adapter.createEvent).not.toHaveBeenCalled();
  });

  it("排程部分成功时只完成对应待办并登记已创建日程的提醒", async () => {
    const schedule = pending();
    schedule.options[0].items.push({ itemNumber: 2, title: "客户电话", date: "2026-09-12", startTime: "16:00", endTime: "17:00", durationMinutes: 60, sourceIds: ["seed_2"] });
    const state = createShortTermStateStore({ pending_schedule: schedule });
    const seedStore = createMemorySeedLiteStore([{ seedId: "seed_1", title: "看材料" }, { seedId: "seed_2", title: "客户电话" }]);
    const adapter = calendar();
    const originalCreate = adapter.createEvent;
    adapter.createEvent = vi.fn(async (event) => event.title === "客户电话"
      ? { ok: false as const, code: "api_error" as const, message: "暂不可用" }
      : originalCreate(event));
    const reminderStore = createMemoryWechatReminderStore();
    const result = await handleCalendarAgentRequest({ text: "选1", state, seedStore, wechatReminderStore: reminderStore, calendar: adapter, decisionClient: { decide: async () => ({ type: "confirm_schedule", confirmed: true }) } });
    expect(result).toMatchObject({ ok: false, calendarChanged: true });
    expect(result.reply).toContain("已新增 1 个日程");
    expect(result.reply).toContain("客户电话");
    expect(result.createdEvents).toHaveLength(1);
    expect(await seedStore.list()).toEqual([{ seedId: "seed_2", title: "客户电话" }]);
    expect(await reminderStore.list()).toHaveLength(1);
    expect(state.snapshot().pending_schedule).toBeUndefined();
    expect(state.snapshot().last_event?.eventId).toBe("evt_1");
  });

  it("部分成功的消息重发不会重新执行整批创建", async () => {
    const adapter = calendar();
    const create = adapter.createEvent;
    adapter.createEvent = vi.fn(async (event) => event.title === "客户电话" ? { ok: false as const, code: "api_error" as const, message: "暂不可用" } : create(event));
    const route = createControlledShadowRoute({ expectedSecret: "test", state: createShortTermStateStore(), calendar: adapter, decisionClient: { decide: async () => ({ type: "create_events", events: [{ title: "看材料", date: "2026-09-12", startTime: "14:00" }, { title: "客户电话", date: "2026-09-12", startTime: "16:00" }] }) } });
    const request = { secret: "test", text: "明天下午2点看材料，4点客户电话", messageId: "partial" };
    expect((await route(request)).calendarChanged).toBe(true);
    expect((await route(request)).actionType).toBe("rejected");
    expect(adapter.createEvent).toHaveBeenCalledTimes(2);
  });

  it("冲突确认创建成功后同步失败仍清除确认状态", async () => {
    const state = createShortTermStateStore({ pending_conflict: { action: { type: "create_event", event: { title: "看材料", date: "2026-09-12", startTime: "14:00" } }, conflicts: [{ title: "已有会议", start: "2026-09-12 14:00" }] } });
    const reminderStore = createMemoryWechatReminderStore();
    reminderStore.addMany = async () => { throw new Error("disk unavailable"); };
    const result = await handleCalendarAgentRequest({ text: "仍然创建", state, calendar: calendar(), wechatReminderStore: reminderStore, decisionClient: { decide: async () => ({ type: "confirm_create", confirmed: true }) } });
    expect(result.ok).toBe(true);
    expect(result.reply).toContain("已新增日程");
    expect(result.reply).toContain("失败");
    expect(state.snapshot().pending_conflict).toBeUndefined();
  });

  it("只先记下已有提醒待办时不能擅自创建日程", async () => {
    const seedStore = createMemorySeedLiteStore([{ seedId: "seed_1", title: "看材料", reminderAt: "2026-09-12 14:00" }]);
    const adapter = calendar();
    const result = await handleCalendarAgentRequest({ text: "看材料先记着，不要安排", state: createShortTermStateStore(), seedStore, calendar: adapter, decisionClient: { decide: async () => ({ type: "remember_todo", title: "看材料", autoSchedule: false }) } });
    expect(result.actionType).toBe("seed_lite");
    expect(adapter.createEvent).not.toHaveBeenCalled();
  });

  it("同一消息同时到达只创建一次", async () => {
    const adapter = calendar();
    const decide = vi.fn(async () => ({ type: "create_event", event: { title: "看材料", date: "2026-09-12", startTime: "14:00" } }));
    const route = createControlledShadowRoute({ expectedSecret: "test", state: createShortTermStateStore(), calendar: adapter, decisionClient: { decide } });
    const results = await Promise.all([1, 2].map(() => route({ secret: "test", text: "明天下午2点看材料", messageId: "same" })));
    expect(adapter.createEvent).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(results.every(result=>result.ok)).toBe(true);
    expect(results.filter(result=>result.calendarChanged)).toHaveLength(1);
    expect(results[1]).toMatchObject({actionType:"replayed",reply:results[0].reply});
    expect(results[1]).not.toHaveProperty("calendarChanged");
  });

  it("前一请求抛错不会阻塞后续请求", async () => {
    const decide = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ type: "list_events", date: "2026-09-12" });
    const route = createControlledShadowRoute({ expectedSecret: "test", state: createShortTermStateStore(), calendar: calendar(), decisionClient: { decide } });
    await route({ secret: "test", text: "查明天日程" }).catch(() => undefined);
    expect((await route({ secret: "test", text: "再查明天日程" })).ok).toBe(true);
  });

  it("选错候选编号后仍能重新选择", async () => {
    const state = createShortTermStateStore({ pending_schedule: pending() });
    const result = await handleCalendarAgentRequest({ text: "选3", state, calendar: calendar(), decisionClient: { decide: async () => ({ type: "confirm_schedule", confirmed: true, optionNumber: 3 }) } });
    expect(result.ok).toBe(false);
    expect(state.snapshot().pending_schedule).toEqual(pending());
  });

  it("日历创建失败保留候选和待办", async () => {
    const state = createShortTermStateStore({ pending_schedule: pending() });
    const seedStore = createMemorySeedLiteStore([{ seedId: "seed_1", title: "看材料" }]);
    const adapter = calendar();
    adapter.createEvent = async () => ({ ok: false, code: "api_error", message: "稍后重试" });
    const result = await handleCalendarAgentRequest({ text: "选1", state, seedStore, calendar: adapter, decisionClient: { decide: async () => ({ type: "confirm_schedule", confirmed: true }) } });
    expect(result.ok).toBe(false);
    expect(state.snapshot().pending_schedule).toEqual(pending());
    expect(await seedStore.list()).toHaveLength(1);
  });

  it("日程已创建但提醒保存失败时保留成功事实并告知提醒失败", async () => {
    const state = createShortTermStateStore();
    const reminderStore = createMemoryWechatReminderStore();
    reminderStore.addMany = async () => { throw new Error("disk unavailable"); };
    const result = await handleCalendarAgentRequest({ text: "明天下午2点看材料", state, calendar: calendar(), wechatReminderStore: reminderStore, decisionClient: { decide: async () => ({ type: "create_event", event: { title: "看材料", date: "2026-09-12", startTime: "14:00" } }) } });
    expect(result.ok).toBe(true);
    expect(result.reply).toContain("已新增日程");
    expect(result.reply).toContain("提醒");
    expect(result.reply).toContain("失败");
    expect(state.snapshot().last_event?.eventId).toBe("evt_1");
  });

  it("删除已成功时提醒清理失败不会保留重复删除入口", async () => {
    const state = createShortTermStateStore({ pending_delete: { source: "last_event", eventId: "evt_1", title: "看材料" } });
    const reminderStore = createMemoryWechatReminderStore();
    reminderStore.cancelForEvents = async () => { throw new Error("disk unavailable"); };
    const result = await handleCalendarAgentRequest({ text: "确认删除", state, calendar: calendar(), wechatReminderStore: reminderStore, decisionClient: { decide: async () => ({ type: "confirm_delete", confirmed: true }) } });
    expect(result.ok).toBe(true);
    expect(result.reply).toContain("已删除日程");
    expect(result.reply).toContain("失败");
    expect(state.snapshot().pending_delete).toBeUndefined();
  });
});
