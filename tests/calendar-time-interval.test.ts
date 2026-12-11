// 日历时间区间测试：检查默认时长、全天排他边界和无效日期，不接触日历服务。

import { describe, expect, it } from "vitest";
import { calendarDayInterval, calendarEventInterval, calendarIntervalsOverlap } from "../src/calendar/time-interval.js";
import { detectCreateConflicts } from "../src/calendar/conflict-guard.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";

describe("calendar time intervals", () => {
  it.each([
    [{ start: "2026-09-11 23:30" }, 60],
    [{ start: "2026-09-11" }, 1440],
    [{ start: "2026-09-11", end: "2026-09-13" }, 2880],
    [{ start: "2026-09-11 23:30", end: "2026-09-12 00:30" }, 60],
  ] as const)("uses the expected duration for %j", (event, duration) => {
    const interval = calendarEventInterval(event);
    expect(interval).not.toBeNull();
    expect(interval!.endMinute - interval!.startMinute).toBe(duration);
  });

  it("does not include an all-day event's exclusive end date", () => {
    const event = calendarEventInterval({ start: "2026-09-11", end: "2026-09-12" })!;
    expect(calendarIntervalsOverlap(event, calendarDayInterval("2026-09-11")!)).toBe(true);
    expect(calendarIntervalsOverlap(event, calendarDayInterval("2026-09-12")!)).toBe(false);
  });

  it("resolves time-only events against the query date", () => {
    expect(calendarEventInterval({ start: "09:00", end: "10:00" }, "2026-09-11"))
      .toEqual(calendarEventInterval({ start: "2026-09-11 09:00", end: "2026-09-11 10:00" }));
  });

  it.each(["2026-02-30", "2026-09-11 24:00", "2026-09-11 10:60", "2026-09-11 10:00:61"])("rejects invalid calendar time %s", (start) => {
    expect(calendarEventInterval({ start })).toBeNull();
  });

  it.each([
    [{ start: "2026-09-11", end: "2026-09-12" }, true],
    [{ start: "2026-09-10", end: "2026-09-11" }, false],
    [{ start: "2026-09-11 11:00", end: "2026-09-11 12:00" }, false],
    [{ start: "2026-09-11 09:30" }, true],
  ] as const)("checks timed creation against %j", async (existing, expectedConflict) => {
    const calendar: CalendarAdapter = {
      async listEvents() { return { ok: true, data: [{ id: "existing", title: "已有事项", ...existing }] }; },
      async createEvent() { throw new Error("不应创建"); },
      async updateEvent() { throw new Error("不应修改"); },
      async deleteEvent() { throw new Error("不应删除"); },
    };
    const result = await detectCreateConflicts({
      type: "create_event",
      event: { title: "新会议", date: "2026-09-11", startTime: "10:00" },
    }, calendar);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.message);
    expect(result.conflicts.length).toBe(expectedConflict ? 1 : 0);
  });
});
