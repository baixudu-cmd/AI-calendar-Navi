// 共用事件 Schema 专属测试：合法到点提醒、来源编号与原时间证据 guard 保持一致。

import { describe, expect, it } from "vitest";
import { EVENT_PROPERTIES, EVENT_REQUIRED } from "../src/contract/event-parameters.js";
import { TOOL_SCHEMAS, toolCallToCalendarAction, validateToolCall, type CalendarToolName } from "../src/tool-contract/index.js";

const event = { title: "续签", date: "2026-10-08", startTime: "09:00", startTimeEvidence: "9点", reminderAtStart: true, sourceIds: ["seed_test"] };
const clarification = { question: "见客户几点？", missing: ["startTime"], createDraft: { title: "见客户", date: "2026-10-08" } };
const eventTools: CalendarToolName[] = [
  "calendar.create_event", "calendar.create_recurring_event", "calendar.create_reminder", "calendar.create_events",
  "calendar.create_and_propose_schedule", "calendar.create_and_clarify", "calendar.update_and_create_events",
];

// 返回各创建工具自己的包装结构，不改变它们的执行合同。
function argumentsFor(toolName: CalendarToolName, draft: Record<string, unknown>) {
  switch (toolName) {
    case "calendar.create_event":
    case "calendar.create_reminder": return draft;
    case "calendar.create_recurring_event": return { ...draft, recurrence: { frequency: "daily" } };
    case "calendar.create_events": return { events: [draft, { ...draft, title: "另一项" }] };
    case "calendar.create_and_propose_schedule": return { events: [draft], date: "2026-10-08", items: [{ title: "整理" }] };
    case "calendar.create_and_clarify": return { events: [draft], clarification };
    case "calendar.update_and_create_events": return { events: [draft], updates: [{ target: { kind: "last_event" }, patch: { title: "新标题" } }] };
    default: throw new Error("未支持的测试工具");
  }
}

describe("shared event parameters", () => {
  it.each(eventTools)("exposes the same supported event fields on %s", (toolName) => {
    const parameters = TOOL_SCHEMAS[toolName].parameters;
    const schema = parameters.properties.events
      ? (parameters.properties.events as { items: { required: string[]; properties: Record<string, unknown> } }).items
      : parameters;
    for (const [key, value] of Object.entries(EVENT_PROPERTIES)) expect(schema.properties[key]).toEqual(value);
    expect(schema.required).toEqual(toolName === "calendar.create_recurring_event" ? [...EVENT_REQUIRED, "recurrence"] : EVENT_REQUIRED);
    expect(schema.required).not.toContain("startTimeEvidence");
  });

  it.each(eventTools)("keeps legal at-start reminders and source IDs through validator and adapter: %s", (toolName) => {
    const validation = validateToolCall({ toolName, arguments: argumentsFor(toolName, event) }, { sourceText: "周四9点续签" });
    expect(validation.ok).toBe(true);
    if (!validation.ok) throw new Error("合法提醒未通过");
    const action = toolCallToCalendarAction(validation.call);
    const events = "event" in action ? [action.event] : "events" in action ? action.events : [];
    expect(events.length).toBeGreaterThan(0);
    for (const draft of events) expect(draft).toMatchObject({ reminderAtStart: true, sourceIds: ["seed_test"] });
  });

  it("preserves the existing state-backed reminder time exception without weakening other create guards", () => {
    const { startTimeEvidence: _evidence, ...stateBacked } = event;
    expect(validateToolCall({ toolName: "calendar.create_reminder", arguments: stateBacked }, { sourceText: "把这个提醒转成日程" }).ok).toBe(true);
    for (const toolName of eventTools.filter((toolName) => toolName !== "calendar.create_reminder")) {
      expect(validateToolCall({ toolName, arguments: argumentsFor(toolName, stateBacked) }, { sourceText: "把这个提醒转成日程" })).toMatchObject({ ok: false, reason: "guard_rejected" });
    }
  });

  it("does not let a reminder without source IDs bypass time evidence", () => {
    const { startTimeEvidence: _evidence, sourceIds: _ids, ...withoutEvidence } = event;
    expect(validateToolCall({ toolName: "calendar.create_reminder", arguments: withoutEvidence }, { sourceText: "转成日程" })).toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it("exposes strict new-tool arguments and only date/startTime questions", () => {
    const schema = TOOL_SCHEMAS["calendar.create_and_clarify"].parameters;
    const nested = schema.properties.clarification as { additionalProperties: boolean; required: string[]; properties: { missing: { items: { enum: string[] } } } };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["events", "clarification"]);
    expect(nested.additionalProperties).toBe(false);
    expect(nested.required).toEqual(["question", "missing", "createDraft"]);
    expect(nested.properties.missing.items.enum).toEqual(["date", "startTime"]);
    expect(TOOL_SCHEMAS["calendar.create_and_propose_schedule"].description).toContain("仅在用户明确请求");
  });
});
