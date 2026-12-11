// 日历动作执行器测试：只验证动作分发，不触碰真实飞书。

import { describe, expect, it } from "vitest";
import { executeCalendarAction } from "../src/calendar/action-executor.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";

function createRecordingAdapter(calls: string[] = []): CalendarAdapter {
  return {
    async createEvent(event) {
      calls.push("create");
      return { ok: true, data: { id: "evt_1", title: event.title, start: `${event.date} ${event.startTime}` } };
    },
    async listEvents() {
      calls.push("list");
      return { ok: true, data: [{ id: "evt_1", title: "见张总", start: "2026-05-09 15:00" }] };
    },
    async updateEvent(input) {
      calls.push("update");
      return { ok: true, data: { id: input.eventId, title: input.patch.title || "见张总", start: "" } };
    },
    async deleteEvent(input) {
      calls.push("delete");
      return { ok: true, data: { eventId: input.eventId } };
    },
  };
}

describe("executeCalendarAction", () => {
  it("dispatches create, list, and update actions to adapter", async () => {
    const calls: string[] = [];
    const adapter = createRecordingAdapter(calls);

    await expect(
      executeCalendarAction(
        { type: "create_event", event: { title: "见张总", date: "2026-05-09", startTime: "15:00" } },
        adapter,
      ),
    ).resolves.toEqual({ ok: true, data: { id: "evt_1", title: "见张总", start: "2026-05-09 15:00" } });

    await expect(executeCalendarAction({ type: "list_events", date: "2026-05-09" }, adapter)).resolves.toEqual({
      ok: true,
      data: [{ id: "evt_1", title: "见张总", start: "2026-05-09 15:00" }],
    });

    await expect(
      executeCalendarAction(
        { type: "update_event", target: { kind: "last_event", eventId: "evt_1" }, patch: { title: "见李总" } },
        adapter,
      ),
    ).resolves.toEqual({ ok: true, data: { id: "evt_1", title: "见李总", start: "" } });

    expect(calls).toEqual(["create", "list", "update"]);
  });

  it("executes batch create through the same calendar adapter", async () => {
    const createdTitles: string[] = [];
    const adapter: CalendarAdapter = {
      ...createRecordingAdapter(),
      async createEvent(event) {
        createdTitles.push(event.title);
        return {
          ok: true,
          data: { id: `evt_${createdTitles.length}`, title: event.title, start: `${event.date} ${event.startTime}` },
        };
      },
    };

    await expect(
      executeCalendarAction(
        {
          type: "create_events",
          events: [
            { title: "投委会", date: "2026-05-12", startTime: "09:00" },
            { title: "客户电话", date: "2026-05-12", startTime: "14:00" },
          ],
        },
        adapter,
      ),
    ).resolves.toEqual({
      ok: true,
      data: [
        { id: "evt_1", title: "投委会", start: "2026-05-12 09:00" },
        { id: "evt_2", title: "客户电话", start: "2026-05-12 14:00" },
      ],
    });
    expect(createdTitles).toEqual(["投委会", "客户电话"]);
  });

  it("retains partial success and remaining items without rollback or retry", async () => {
    let createCalls = 0;
    const otherCalls: string[] = [];
    const adapter: CalendarAdapter = {
      ...createRecordingAdapter(otherCalls),
      async createEvent(event) {
        createCalls += 1;
        if (createCalls === 2) return { ok: false, code: "api_error", message: "第二条写入失败。" };
        return { ok: true, data: { id: "evt_1", title: event.title, start: `${event.date} ${event.startTime}` } };
      },
    };

    await expect(
      executeCalendarAction(
        {
          type: "create_events",
          events: [
            { title: "投委会", date: "2026-05-12", startTime: "09:00" },
            { title: "客户电话", date: "2026-05-12", startTime: "14:00" },
            { title: "复盘", date: "2026-05-12", startTime: "20:00" },
          ],
        },
        adapter,
      ),
    ).resolves.toEqual({
      ok: false,
      code: "api_error",
      message: "第二条写入失败。",
      partialData: [{ id: "evt_1", title: "投委会", start: "2026-05-12 09:00" }],
      failedItem: {
        itemNumber: 2,
        event: { title: "客户电话", date: "2026-05-12", startTime: "14:00" },
      },
      unexecutedItems: [{
        itemNumber: 3,
        event: { title: "复盘", date: "2026-05-12", startTime: "20:00" },
      }],
    });
    expect(createCalls).toBe(2);
    expect(otherCalls).toEqual([]);
  });

  it.each([0, 2])("preserves exact batch boundaries when item index %i fails", async (failedIndex) => {
    const events = [
      { title: "第一条", date: "2026-05-12", startTime: "09:00" },
      { title: "第二条", date: "2026-05-12", startTime: "14:00" },
      { title: "第三条", date: "2026-05-12", startTime: "20:00" },
    ];
    const returnedEvents = events.map((event, index) => ({
      id: `evt_${index + 1}`,
      title: `工具确认：${event.title}`,
      start: `${event.date} ${event.startTime}`,
      location: "工具返回的地点",
    }));
    const attempts: string[] = [];
    const otherCalls: string[] = [];
    const result = await executeCalendarAction({ type: "create_events", events }, {
      ...createRecordingAdapter(otherCalls),
      async createEvent(event) {
        const index = attempts.length;
        attempts.push(event.title);
        if (index === failedIndex) return { ok: false, code: "network_error", message: "请求连接断开。" };
        return { ok: true, data: returnedEvents[index] };
      },
    });

    expect(result).toEqual({
      ok: false,
      code: "network_error",
      message: "请求连接断开。",
      partialData: returnedEvents.slice(0, failedIndex),
      failedItem: { itemNumber: failedIndex + 1, event: events[failedIndex] },
      unexecutedItems: events.slice(failedIndex + 1).map((event, offset) => ({
        itemNumber: failedIndex + offset + 2,
        event,
      })),
    });
    expect(attempts).toEqual(events.slice(0, failedIndex + 1).map((event) => event.title));
    expect(otherCalls).toEqual([]);
  });

  it("skips clarify, schedule controls, and daily briefing without calling adapter", async () => {
    const calls: string[] = [];
    const adapter = createRecordingAdapter(calls);

    await expect(
      executeCalendarAction({ type: "clarify", question: "几点？", missing: ["startTime"] }, adapter),
    ).resolves.toEqual({
      ok: false,
      code: "skipped",
      message: "clarify 不执行日历工具。",
    });

    await expect(executeCalendarAction({ type: "daily_briefing", briefingType: "morning" }, adapter)).resolves.toEqual({
      ok: false,
      code: "skipped",
      message: "daily_briefing 留到后续阶段处理。",
    });

    await expect(
      executeCalendarAction({ type: "propose_schedule", date: "2026-05-12", items: [{ title: "看材料" }] }, adapter),
    ).resolves.toEqual({
      ok: false,
      code: "skipped",
      message: "propose_schedule 由 API Bridge 生成排程推荐。",
    });

    await expect(executeCalendarAction({ type: "confirm_schedule", confirmed: true, optionNumber: 1 }, adapter)).resolves.toEqual({
      ok: false,
      code: "skipped",
      message: "confirm_schedule 由 API Bridge 执行排程确认。",
    });

    await expect(executeCalendarAction({ type: "dismiss_context" }, adapter)).resolves.toEqual({
      ok: false,
      code: "skipped",
      message: "dismiss_context 由 API Bridge 清理短期上下文。",
    });

    expect(calls).toEqual([]);
  });

  it("skips briefing item update without writing calendar", async () => {
    const calls: string[] = [];
    const adapter = createRecordingAdapter(calls);

    await expect(
      executeCalendarAction(
        { type: "update_event", target: { kind: "briefing_item", itemNumber: 1 }, patch: { title: "见李总" } },
        adapter,
      ),
    ).resolves.toEqual({
      ok: false,
      code: "skipped",
      message: "briefing_item 修改留到日报阶段处理。",
    });

    expect(calls).toEqual([]);
  });
});
