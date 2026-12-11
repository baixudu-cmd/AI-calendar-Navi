// 时间证据隔离回归：覆盖所有创建工具，保护中文时间、共享证据和来源引用兼容。

import { describe, expect, it } from "vitest";
import { normalizeDecision } from "../src/contract/index.js";
import { toolCallToCalendarAction, validateToolCall } from "../src/tool-contract/index.js";

const tools = [
  "calendar.create_event",
  "calendar.create_recurring_event",
  "calendar.create_reminder",
  "calendar.create_events",
  "calendar.create_and_propose_schedule",
  "calendar.create_and_clarify",
  "calendar.update_and_create_events",
] as const;

// 为每个创建入口构造同一条待校验事项，批量入口另带一条有效事项。
function callFor(toolName: typeof tools[number], event: Record<string, unknown>) {
  const first = { title: "开会", date: "2026-10-09", startTime: "09:00", startTimeEvidence: "上午9点" };
  const clarification = { question: "整理资料哪天、几点？", missing: ["date", "startTime"], createDraft: { title: "整理资料" } };
  switch (toolName) {
    case "calendar.create_events":
      return { toolName, arguments: { events: [first, event] } };
    case "calendar.create_and_propose_schedule":
      return { toolName, arguments: { events: [event], items: [{ title: "整理资料" }] } };
    case "calendar.create_and_clarify":
      return { toolName, arguments: { events: [event], clarification } };
    case "calendar.update_and_create_events":
      return { toolName, arguments: { updates: [{ target: { kind: "last_event" }, patch: { title: "旧会议" } }], events: [event] } };
    case "calendar.create_recurring_event":
      return { toolName, arguments: { ...event, recurrence: { frequency: "daily" } } };
    default:
      return { toolName, arguments: event };
  }
}

// 补齐所有工具共用的标题与日期，不从原文解析任何时间。
function eventWith(startTime: string, startTimeEvidence?: string) {
  return { title: "见张总", date: "2026-10-09", startTime, ...(startTimeEvidence !== undefined ? { startTimeEvidence } : {}) };
}

describe.each(tools)("%s 时间证据隔离", (toolName) => {
  it.each([
    ["09:00", "下午3点", "下午3点见张总"],
    ["15:00", "下午3点半", "下午3点半见张总，下午3点取快递"],
    ["08:00", "18:00", "18:00见张总"],
    ["01:00", "十一点", "十一点见张总"],
    ["06:00", "晚上六点", "晚上六点见张总"],
    ["18:00", "晚上6点30", "晚上6点30见张总"],
    ["15:00", "下午", "下午见张总，下午3点取快递"],
    ["08:00", "08:00", "18:00见张总"],
    ["17:00", "17:00", "下午3点见张总"],
    ["04:00", "下午4点", "下午4点见张总"],
    ["04:00", "晚上四点", "晚上四点见张总"],
    ["04:15", "下午4点15分", "下午4点15分见张总"],
    ["04:15", "晚上4:15", "晚上4:15见张总"],
    ["16:00", "上午四点", "上午四点见张总"],
    ["20:00", "8点", "晚上7点开会，8点见客"],
    ["20:00", "八点", "晚上七点开会，八点见客"],
    ["15:00", "3点", "下午2点开会，3点见客"],
    ["20:00", "上午7点开会，8点见客", "上午7点开会，8点见客"],
  ])("拒绝不属于本条证据的时刻 %s / %s", (startTime, evidence, text) => {
    const result = validateToolCall(callFor(toolName, eventWith(startTime, evidence)), { sourceText: `明天上午9点开会，${text}` });
    expect(result).toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it("原文有时间也不能代替缺失的证据字段", () => {
    expect(validateToolCall(callFor(toolName, eventWith("15:00")), { sourceText: "明天上午9点开会，下午3点见张总" }))
      .toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it.each([
    ["15:00", "下午三点", "下午三点见张总"],
    ["14:00", "下午两点", "下午两点见张总"],
    ["14:15", "下午两点15分", "下午两点15分见张总"],
    ["18:00", "下午六点", "下午六点见张总"],
    ["18:30", "下午 6 点半", "下午 6 点半见张总"],
    ["19:30", "晚上七点半", "晚上七点半见张总"],
    ["15:30", "下午3:30", "下午３：３０见张总"],
    ["15:30", "3:30", "下午３：３０见张总"],
    ["14:00", "14:00", "下午2点见张总"],
    ["09:00", "9点钟", "9点钟见张总"],
    ["04:00", "早上4点", "早上4点见张总"],
    ["04:00", "上午四点", "上午四点见张总"],
    ["04:15", "早上4点15分", "早上4点15分见张总"],
    ["04:15", "上午04:15", "上午０４：１５见张总"],
    ["04:30", "早上四点半", "早上四点半见张总"],
    ["04:00", "04:00", "早上4点见张总"],
    ["00:00", "上午零点", "上午零点见张总"],
    ["04:00", "凌晨四点", "凌晨四点见张总"],
    ["04:15", "凌晨4点15分", "凌晨4点15分见张总"],
    ["20:00", "晚上7点开会，8点见客", "晚上7点开会，8点见客"],
    ["20:00", "晚上七点开会，八点见客", "晚上七点开会，八点见客"],
    ["20:15", "晚上7点开会，八点15分见客", "晚上7点开会，八点15分见客"],
    ["20:30", "晚上七点开会，8点半见客", "晚上七点开会，8点半见客"],
    ["15:00", "下午2点开会，3点见客", "下午2点开会，3点见客"],
    ["15:30", "下午两点开会，三点半见客", "下午两点开会，三点半见客"],
    ["18:00", "下午5点开会，六点见客", "下午5点开会，六点见客"],
  ])("保留有效时间表达 %s / %s", (startTime, evidence, text) => {
    const result = validateToolCall(callFor(toolName, eventWith(startTime, evidence)), { sourceText: `明天上午9点开会，${text}` });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(normalizeDecision(toolCallToCalendarAction(result.call)).ok).toBe(true);
  });

  it("保留未传原文的历史合同调用方式", () => {
    expect(validateToolCall(callFor(toolName, eventWith("15:00"))).ok).toBe(true);
  });
});

describe("时间证据兼容边界", () => {
  it("同一时刻的多日期提醒仍可共享原文证据", () => {
    const result = validateToolCall({
      toolName: "calendar.create_events",
      arguments: { events: ["2026-10-09", "2026-10-10"].map((date) => ({ ...eventWith("09:00", "9点钟"), date, reminderAtStart: true })) },
    }, { sourceText: "10月9号和10月10号的9点钟，分别提醒我见张总" });
    expect(result.ok).toBe(true);
  });

  it("已知时间的追问草稿也不能借用明确事项的时间", () => {
    const result = validateToolCall({
      toolName: "calendar.create_and_clarify",
      arguments: {
        events: [{ ...eventWith("09:00", "上午9点"), title: "开会" }],
        clarification: { question: "见张总哪天？", missing: ["date"], createDraft: { title: "见张总", startTime: "09:00", startTimeEvidence: "下午3点" } },
      },
    }, { sourceText: "明天上午9点开会，下午3点见张总" });
    expect(result).toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it.each(tools)("来源引用例外不扩大到其他创建工具：%s", (toolName) => {
    const result = validateToolCall(callFor(toolName, { ...eventWith("08:00"), sourceIds: ["seed_existing"] }), { sourceText: "把这个提醒转成日程" });
    expect(result.ok).toBe(toolName === "calendar.create_reminder");
    if (result.ok) expect(result.call.arguments).toMatchObject({ sourceIds: ["seed_existing"], reminderAtStart: true });
  });
});
