// 日历审查回归测试：使用内存替身检查日期、冲突和批量结果，不访问真实日历。

import { describe, expect, it } from "vitest";
import { executeCalendarAction, type CalendarAdapter } from "../src/calendar/action-executor.js";
import { detectCreateConflicts } from "../src/calendar/conflict-guard.js";
import { normalizeExplicitWeekdayCreateDates } from "../src/calendar/weekday-guard.js";
import { mapCreateEventPayload } from "../src/calendar/feishu/mapper.js";
import { deleteManyEvents } from "../src/calendar-api/index.js";

// 未显式提供的操作立即报错，防止复现测试意外调用其他能力。
function calendarStub(overrides: Partial<CalendarAdapter>): CalendarAdapter {
  return {
    async createEvent() { throw new Error("未配置创建替身"); },
    async listEvents() { throw new Error("未配置查询替身"); },
    async updateEvent() { throw new Error("未配置修改替身"); },
    async deleteEvent() { throw new Error("未配置删除替身"); },
    ...overrides,
  };
}

describe("calendar review regressions", () => {
  it("keeps next Friday in the next calendar week when today is Wednesday", () => {
    const result = normalizeExplicitWeekdayCreateDates({
      text: "下周五15点开会",
      now: "2026-09-09T10:00:00+08:00",
      timezone: "Asia/Shanghai",
      action: {
        type: "create_event",
        event: { title: "开会", date: "2026-09-18", startTime: "15:00" },
      },
    });

    expect(result).toMatchObject({
      ok: true,
      action: { type: "create_event", event: { date: "2026-09-18" } },
    });
  });

  it("checks the same default duration that the Feishu mapper writes", async () => {
    const event = { title: "新会议", date: "2026-09-11", startTime: "10:00" };
    const payload = mapCreateEventPayload(event);
    expect(Number(payload.end_time.timestamp) - Number(payload.start_time.timestamp)).toBe(3600);

    const result = await detectCreateConflicts({ type: "create_event", event }, calendarStub({
      async listEvents() {
        return {
          ok: true,
          data: [{ id: "evt_existing", title: "已有会议", start: "2026-09-11 10:30", end: "2026-09-11 11:30" }],
        };
      },
    }));

    expect(result).toMatchObject({
      ok: true,
      conflicts: [{ existingEventId: "evt_existing" }],
    });
  });

  it("retains the created event identity when a later batch item fails", async () => {
    const createdIds: string[] = [];
    let attempts = 0;
    const result = await executeCalendarAction({
      type: "create_events",
      events: [
        { title: "第一条", date: "2026-09-11", startTime: "10:00" },
        { title: "第二条", date: "2026-09-11", startTime: "14:00" },
      ],
    }, calendarStub({
      async createEvent(event) {
        attempts += 1;
        if (attempts === 2) return { ok: false, code: "api_error", message: "第二条失败" };
        createdIds.push("evt_created_first");
        return { ok: true, data: { id: "evt_created_first", title: event.title, start: `${event.date} ${event.startTime}` } };
      },
    }));

    expect(attempts).toBe(2);
    expect(createdIds).toEqual(["evt_created_first"]);
    expect(result.ok).toBe(false);
    // 不预设修复后的结果字段名，但返回结果必须保留已经成功创建的事件标识。
    expect(JSON.stringify(result)).toContain("evt_created_first");
  });

  it("retains deleted event identities when a later batch deletion fails", async () => {
    const deletedIds: string[] = [];
    const attemptedIds: string[] = [];
    const result = await deleteManyEvents(calendarStub({
      async deleteEvent({ eventId }) {
        attemptedIds.push(eventId);
        if (eventId === "evt_second") return { ok: false, code: "api_error", message: "第二条失败" };
        deletedIds.push(eventId);
        return { ok: true, data: { eventId } };
      },
    }), { eventIds: ["evt_deleted_first", "evt_second"], confirmed: true });

    expect(attemptedIds).toEqual(["evt_deleted_first", "evt_second"]);
    expect(deletedIds).toEqual(["evt_deleted_first"]);
    expect(result.ok).toBe(false);
    // 上层需要成功删除的标识来取消提醒；错误结果不能把这一事实丢掉。
    expect(JSON.stringify(result)).toContain("evt_deleted_first");
  });
});
