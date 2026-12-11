// 故障原句的共享时间证据与到点提醒标志必须保留。
import { describe, expect, it } from "vitest";
import { validateToolCall, toolCallToCalendarAction } from "../src/tool-contract/index.js";

describe("多日期到点提醒", () => {
  it("允许两天复用原文9点钟，不改成不存在的时间证据", () => {
    const result = validateToolCall({
      toolName: "calendar.create_events",
      arguments: { events: ["2026-10-02", "2026-10-03"].map(date => ({ title: "续签进京证", date, startTime: "09:00", startTimeEvidence: "9点钟", reminderAtStart: true })) },
    }, { sourceText: "10月2号和10月3号的9点钟，分别提醒我要续签进京证" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(toolCallToCalendarAction(result.call)).toMatchObject({ type: "create_events", events: [{ reminderAtStart: true }, { reminderAtStart: true }] });
  });
});
