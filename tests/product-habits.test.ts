// 产品习惯回归：用内存状态和模拟日历检查推荐确认、待办记录与分组编号。
import { describe, expect, it, vi } from "vitest";
import { handleCalendarAgentRequest } from "../src/agent-api/index.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";
import type { SeedLiteItem } from "../src/seed-lite/index.js";
import { createMemorySeedLiteStore } from "../src/seed-lite/index.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { toolCallToCalendarAction, validateToolCall } from "../src/tool-contract/index.js";
import { createMemoryWechatReminderStore } from "../src/wechat-reminder/index.js";

const NOW = "2026-05-14T10:10:00+08:00";

// 所有日历操作均在内存中模拟，保留调用记录以检查零调用和一次写入。
function createHarness(items: SeedLiteItem[] = []) {
  const events: Array<{ id: string; title: string; start: string; end?: string }> = [];
  const calendar = {
    createEvent: vi.fn<CalendarAdapter["createEvent"]>(async (event) => {
      const created = {
        id: `evt_${events.length + 1}`,
        title: event.title,
        start: `${event.date} ${event.startTime}`,
        ...(event.endTime ? { end: `${event.date} ${event.endTime}` } : {}),
      };
      events.push(created);
      return { ok: true, data: created };
    }),
    listEvents: vi.fn<CalendarAdapter["listEvents"]>(async () => ({ ok: true, data: structuredClone(events) })),
    updateEvent: vi.fn<CalendarAdapter["updateEvent"]>(async () => ({ ok: false, code: "api_error", message: "本用例不应修改日程。" })),
    deleteEvent: vi.fn<CalendarAdapter["deleteEvent"]>(async () => ({ ok: false, code: "api_error", message: "本用例不应删除日程。" })),
  };
  const state = createShortTermStateStore();
  const seedStore = createMemorySeedLiteStore(items);
  const complete = vi.spyOn(seedStore, "complete");
  const wechatReminderStore = createMemoryWechatReminderStore();

  // 每轮提供一次固定模型决策，不访问模型服务或真实日历。
  async function request(text: string, decision: unknown) {
    return handleCalendarAgentRequest({
      text,
      now: NOW,
      timezone: "Asia/Shanghai",
      state,
      seedStore,
      wechatReminderStore,
      calendar,
      decisionClient: { decide: async () => decision },
    });
  }

  return { calendar, state, seedStore, complete, wechatReminderStore, events, request };
}

// 推荐和只读操作不得新增、修改或删除日历事项。
function expectNoCalendarWrites(harness: ReturnType<typeof createHarness>) {
  expect(harness.calendar.createEvent).not.toHaveBeenCalled();
  expect(harness.calendar.updateEvent).not.toHaveBeenCalled();
  expect(harness.calendar.deleteEvent).not.toHaveBeenCalled();
  expect(harness.events).toEqual([]);
}

// 默认记录待办及拒绝含糊目标时，连日历查询也不应发生。
function expectNoCalendarCalls(harness: ReturnType<typeof createHarness>) {
  expectNoCalendarWrites(harness);
  expect(harness.calendar.listEvents).not.toHaveBeenCalled();
}

// 各组交错存放，组内第二项与全局第二项不同。
function mixedItems(): SeedLiteItem[] {
  return [
    { seedId: "seed_reminder_1", title: "订票", reminderAt: "2026-05-15 09:00" },
    { seedId: "seed_schedule_1", title: "整理材料", targetDate: "2026-05-15" },
    { seedId: "seed_todo_1", title: "写邮件" },
    { seedId: "seed_reminder_2", title: "体检", reminderAt: "2026-05-16 08:00" },
    { seedId: "seed_schedule_2", title: "核对预算", targetDate: "2026-05-16" },
    { seedId: "seed_todo_2", title: "拿币" },
  ];
}

describe("产品习惯", () => {
  it.each([undefined, true])("问合适时间时只留下推荐，旧 autoCreate=%s 也不写入", async (autoCreate) => {
    const items = [{ seedId: "seed_1", title: "看 DCF 模型" }];
    const harness = createHarness(items);

    const result = await harness.request("你觉得什么时候合适", {
      type: "propose_schedule",
      items: [],
      ...(autoCreate === undefined ? {} : { autoCreate }),
    });

    expect(result).toMatchObject({ ok: true, actionType: "propose_schedule" });
    expect(result.reply).toContain("可选时间");
    expect(result.reply).not.toContain("已新增");
    expect(harness.state.snapshot().pending_schedule?.options[0].items[0]).toMatchObject({ title: "看 DCF 模型", sourceIds: ["seed_1"] });
    expect(harness.state.snapshot().last_event).toBeUndefined();
    expectNoCalendarWrites(harness);
    expect(harness.complete).not.toHaveBeenCalled();
    await expect(harness.seedStore.list()).resolves.toEqual(items);
    await expect(harness.wechatReminderStore.list()).resolves.toEqual([]);
  });

  it("下一轮确认后只创建一次，只移除对应待办，重复确认不重复写入", async () => {
    const items = [{ seedId: "seed_1", title: "看 DCF 模型" }, { seedId: "seed_2", title: "写邮件" }];
    const harness = createHarness(items);
    const proposed = await harness.request("给看 DCF 模型推荐时间", {
      type: "propose_schedule", autoCreate: true, date: "2026-05-15",
      items: [{ target: { seedId: "seed_1" } }],
    });
    expect(proposed).toMatchObject({ ok: true, actionType: "propose_schedule" });
    const slot = harness.state.snapshot().pending_schedule!.options[0].items[0];
    expectNoCalendarWrites(harness);
    expect(harness.complete).not.toHaveBeenCalled();
    await expect(harness.seedStore.list()).resolves.toEqual(items);

    const confirmed = await harness.request("确认第一个", { type: "confirm_schedule", confirmed: true, optionNumber: 1 });

    expect(confirmed).toMatchObject({ ok: true, actionType: "create_event" });
    expect(harness.calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(harness.calendar.createEvent).toHaveBeenCalledWith(expect.objectContaining({ title: slot.title, date: slot.date, startTime: slot.startTime }));
    expect(harness.calendar.updateEvent).not.toHaveBeenCalled();
    expect(harness.calendar.deleteEvent).not.toHaveBeenCalled();
    expect(harness.events).toEqual([{ id: "evt_1", title: slot.title, start: `${slot.date} ${slot.startTime}`, end: `${slot.date} ${slot.endTime}` }]);
    expect(harness.complete).toHaveBeenCalledTimes(1);
    expect(harness.complete).toHaveBeenCalledWith(["seed_1"]);
    await expect(harness.seedStore.list()).resolves.toEqual([items[1]]);
    expect(harness.state.snapshot().pending_schedule).toBeUndefined();
    await expect(harness.wechatReminderStore.list()).resolves.toMatchObject([{ eventId: "evt_1", title: slot.title }]);

    const repeated = await harness.request("再确认第一个", { type: "confirm_schedule", confirmed: true, optionNumber: 1 });
    expect(repeated.ok).toBe(false);
    expect(harness.calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(harness.complete).toHaveBeenCalledTimes(1);
    await expect(harness.seedStore.list()).resolves.toEqual([items[1]]);
  });

  it("确认时创建失败仍保留待办和推荐，不登记提醒", async () => {
    const items = [{ seedId: "seed_1", title: "看 DCF 模型" }];
    const harness = createHarness(items);
    await harness.request("推荐看 DCF 模型的时间", { type: "propose_schedule", items: [{ target: { seedId: "seed_1" } }] });
    const pending = harness.state.snapshot().pending_schedule;
    harness.calendar.createEvent.mockResolvedValueOnce({ ok: false, code: "api_error", message: "模拟创建失败。" });

    const result = await harness.request("确认第一个", { type: "confirm_schedule", confirmed: true, optionNumber: 1 });

    expect(result.ok).toBe(false);
    expect(harness.calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(harness.events).toEqual([]);
    expect(harness.complete).not.toHaveBeenCalled();
    expect(harness.state.snapshot().pending_schedule).toEqual(pending);
    await expect(harness.seedStore.list()).resolves.toEqual(items);
    await expect(harness.wechatReminderStore.list()).resolves.toEqual([]);
  });

  it.each([undefined, false])("默认待办只记录，autoSchedule=%s 时零日历调用", async (autoSchedule) => {
    const harness = createHarness();
    const result = await harness.request("记一下整理路演材料", {
      type: "remember_todo", title: "整理路演材料",
      ...(autoSchedule === undefined ? {} : { autoSchedule }),
    });

    expect(result).toMatchObject({ ok: true, actionType: "seed_lite" });
    expectNoCalendarCalls(harness);
    expect(harness.complete).not.toHaveBeenCalled();
    expect(harness.state.snapshot().pending_schedule).toBeUndefined();
    await expect(harness.seedStore.list()).resolves.toEqual([expect.objectContaining({ seedId: expect.any(String), title: "整理路演材料" })]);
    await expect(harness.wechatReminderStore.list()).resolves.toEqual([]);
  });

  it("显式旧 autoSchedule=true 只推荐，确认前不移除待办", async () => {
    const harness = createHarness();
    const result = await harness.request("帮我安排整理材料", { type: "remember_todo", title: "整理材料", autoSchedule: true });

    expect(result).toMatchObject({ ok: true, actionType: "propose_schedule" });
    expectNoCalendarWrites(harness);
    expect(harness.complete).not.toHaveBeenCalled();
    const items = await harness.seedStore.list();
    expect(items).toHaveLength(1);
    expect(harness.state.snapshot().pending_schedule?.options[0].items[0].sourceIds).toEqual([items[0].seedId]);
    await expect(harness.wechatReminderStore.list()).resolves.toEqual([]);

    const confirmed = await harness.request("确认第一个", { type: "confirm_schedule", confirmed: true });
    expect(confirmed).toMatchObject({ ok: true, actionType: "create_event" });
    expect(harness.calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(harness.complete).toHaveBeenCalledWith([items[0].seedId]);
    await expect(harness.seedStore.list()).resolves.toEqual([]);
  });

  it("混合收件箱每个分组从一编号，查看零日历调用", async () => {
    const items = mixedItems();
    const harness = createHarness(items);
    const result = await harness.request("看看待推进收件箱", { type: "manage_todos", operation: "list" });

    expect(result).toMatchObject({ ok: true, actionType: "manage_todos" });
    expect(result.reply).toContain("待推进：\n1. 写邮件\n2. 拿币");
    expect(result.reply).toContain("待安排：\n1. 整理材料（2026-05-15）\n2. 核对预算（2026-05-16）");
    expect(result.reply).toContain("待提醒：\n1. 订票（提醒：2026-05-15 09:00）\n2. 体检（提醒：2026-05-16 08:00）");
    expectNoCalendarCalls(harness);
    await expect(harness.seedStore.list()).resolves.toEqual(items);
  });

  it.each([
    { group: "pending_todo", text: "待推进里的第二个完成了", operation: "complete", seedId: "seed_todo_2" },
    { group: "pending_schedule", text: "待安排里的第二个完成了", operation: "complete", seedId: "seed_schedule_2" },
    { group: "pending_reminder", text: "待提醒里的第二个不用提醒", operation: "update", seedId: "seed_reminder_2" },
  ])("混合编号选择 $group 的第二个只改对应项", async ({ group, text, operation, seedId }) => {
    const items = mixedItems();
    const harness = createHarness(items);
    const result = await harness.request(text, {
      type: "manage_todos", operation, target: { group, itemNumber: 2 },
      ...(operation === "update" ? { patch: { clearReminder: true } } : {}),
    });

    expect(result).toMatchObject({ ok: true, actionType: "manage_todos" });
    expectNoCalendarCalls(harness);
    const expected = operation === "update"
      ? items.map((item) => item.seedId === seedId ? { seedId, title: item.title } : item)
      : items.filter((item) => item.seedId !== seedId);
    await expect(harness.seedStore.list()).resolves.toEqual(expected);
    if (operation === "complete") expect(harness.complete).toHaveBeenCalledWith([seedId]);
    else expect(harness.complete).not.toHaveBeenCalled();
  });

  it("混合待安排组第二个推荐和确认都引用对应 seed", async () => {
    const items = mixedItems();
    const harness = createHarness(items);
    const proposed = await harness.request("待安排里的第二个安排一下", {
      type: "propose_schedule", autoCreate: true, items: [{ target: { group: "pending_schedule", itemNumber: 2 } }],
    });

    expect(proposed).toMatchObject({ ok: true, actionType: "propose_schedule" });
    expectNoCalendarWrites(harness);
    await expect(harness.seedStore.list()).resolves.toEqual(items);
    expect(harness.state.snapshot().pending_schedule?.options[0].items[0]).toMatchObject({ title: "核对预算", date: "2026-05-16", sourceIds: ["seed_schedule_2"] });

    const confirmed = await harness.request("确认第一个", { type: "confirm_schedule", confirmed: true });
    expect(confirmed).toMatchObject({ ok: true, actionType: "create_event" });
    expect(harness.calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(harness.complete).toHaveBeenCalledWith(["seed_schedule_2"]);
    await expect(harness.seedStore.list()).resolves.toEqual(items.filter((item) => item.seedId !== "seed_schedule_2"));
  });

  it.each([
    { type: "manage_todos", operation: "complete", target: { itemNumber: 2 } },
    { type: "manage_todos", operation: "delete", target: { itemNumbers: [1, 2] } },
    { type: "manage_todos", operation: "shelve", target: { itemNumber: 2 } },
    { type: "manage_todos", operation: "update", target: { itemNumber: 2 }, patch: { clearReminder: true } },
    { type: "propose_schedule", autoCreate: true, items: [{ target: { itemNumber: 2 } }] },
  ])("混合分组缺 group 时拒绝猜测：%j", async (decision) => {
    const items = mixedItems();
    const harness = createHarness(items);
    const result = await harness.request("处理第二个", decision);

    expect(result).toMatchObject({ ok: false, actionType: decision.type });
    expect(result.reply).toContain("不同分组");
    expectNoCalendarCalls(harness);
    expect(harness.complete).not.toHaveBeenCalled();
    expect(harness.state.snapshot().pending_schedule).toBeUndefined();
    await expect(harness.seedStore.list()).resolves.toEqual(items);
    await expect(harness.wechatReminderStore.list()).resolves.toEqual([]);
  });

  it.each([undefined, false, true])("已有提醒的 remember_todo 不偷偷创建，autoSchedule=%s", async (autoSchedule) => {
    const items = [{ seedId: "seed_reminder", title: "订1011的PS", reminderAt: "2026-05-16 08:00" }];
    const harness = createHarness(items);
    const result = await harness.request("把第一个提醒转成日程，到时候提醒我", {
      type: "remember_todo", title: "订1011的PS",
      ...(autoSchedule === undefined ? {} : { autoSchedule }),
    });

    expect(result).toMatchObject({ ok: true, actionType: autoSchedule === true ? "propose_schedule" : "seed_lite" });
    expect(result.reply).not.toContain("已新增");
    expectNoCalendarWrites(harness);
    if (autoSchedule !== true) expectNoCalendarCalls(harness);
    expect(harness.complete).not.toHaveBeenCalled();
    expect(harness.state.snapshot().last_event).toBeUndefined();
    await expect(harness.seedStore.list()).resolves.toEqual(items);
    await expect(harness.wechatReminderStore.list()).resolves.toEqual([]);
  });

  it("明确使用提醒创建工具及来源时间才创建到点提醒，并移除对应待办", async () => {
    const items = [{ seedId: "seed_reminder", title: "订1011的PS", reminderAt: "2026-05-16 08:00" }, { seedId: "seed_other", title: "写邮件" }];
    const harness = createHarness(items);
    const text = "把订1011的PS这个提醒转成日程，到时候提醒我";
    const validated = validateToolCall({
      toolName: "calendar.create_reminder",
      arguments: { title: "订1011的PS", date: "2026-05-16", startTime: "08:00", sourceIds: ["seed_reminder"] },
    }, { sourceText: text });
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error("来源时间提醒工具未通过校验。");
    const result = await harness.request(text, toolCallToCalendarAction(validated.call));

    expect(result).toMatchObject({ ok: true, actionType: "create_event" });
    expect(harness.calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(harness.events).toEqual([{ id: "evt_1", title: "订1011的PS", start: "2026-05-16 08:00" }]);
    expect(harness.calendar.updateEvent).not.toHaveBeenCalled();
    expect(harness.calendar.deleteEvent).not.toHaveBeenCalled();
    expect(harness.complete).toHaveBeenCalledTimes(1);
    expect(harness.complete).toHaveBeenCalledWith(["seed_reminder"]);
    await expect(harness.seedStore.list()).resolves.toEqual([items[1]]);
    await expect(harness.wechatReminderStore.list()).resolves.toMatchObject([
      { eventId: "evt_1", title: "订1011的PS", start: "2026-05-16 08:00", leadMinutes: 0, leadSource: "at_start", status: "pending" },
    ]);
  });
});
