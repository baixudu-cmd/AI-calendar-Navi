// 相对星期测试：检查自然周锚点及跨月跨年，不运行任何日历操作。

import { describe, expect, it } from "vitest";
import { normalizeExplicitWeekdayCreateDates } from "../src/calendar/weekday-guard.js";

describe("next calendar week anchoring", () => {
  it.each([
    ["2026-09-09", "下周五15点开会", "2026-09-18"],
    ["2026-09-09", "下周一15点开会", "2026-09-14"],
    ["2026-09-09", "下周三15点开会", "2026-09-16"],
    ["2026-09-13", "下周一15点开会", "2026-09-14"],
    ["2026-09-13", "下周日15点开会", "2026-09-20"],
    ["2026-09-28", "下周五15点开会", "2026-10-09"],
    ["2026-12-30", "下周五15点开会", "2027-01-08"],
    ["2026-09-09", "周五15点开会", "2026-09-11"],
  ])("resolves %s / %s to %s", (date, text, expectedDate) => {
    expect(normalizeExplicitWeekdayCreateDates({
      text,
      now: `${date}T10:00:00+08:00`,
      timezone: "Asia/Shanghai",
      action: { type: "create_event", event: { title: "开会", date: expectedDate, startTime: "15:00" } },
    })).toMatchObject({ ok: true, action: { event: { date: expectedDate } } });
  });
});
