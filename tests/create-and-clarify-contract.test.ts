// 创建追问合同专属测试，覆盖时间证据、草稿缺字段、内部归一化和模型提示词。

import { describe, expect, it } from "vitest";
import { normalizeDecision } from "../src/contract/index.js";
import { createModelDecisionClient } from "../src/decision/model/client.js";
import { buildModelDecisionMessages } from "../src/decision/model/prompt.js";
import { runDecisionLoop } from "../src/loop/index.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { toolCallToCalendarAction, validateToolCall } from "../src/tool-contract/index.js";

const sourceText = "周四下午fanyu\n周四晚上6点sally";

// 构造混合输入，只让明确的 sally 进入创建数组。
function mixedCall() {
  return {
    toolName: "calendar.create_and_clarify",
    arguments: {
      events: [{ title: "sally", date: "2026-10-08", startTime: "18:00", startTimeEvidence: "晚上6点" }],
      clarification: {
        question: "fanyu 周四下午几点开始？",
        missing: ["startTime"],
        createDraft: { title: "fanyu", date: "2026-10-08", notes: "下午" },
      },
    },
  };
}

describe("create_and_clarify contract", () => {
  it("adapts and normalizes the mixed example without writing the unknown time", () => {
    const validation = validateToolCall(mixedCall(), { sourceText });
    expect(validation.ok).toBe(true);
    if (!validation.ok) throw new Error("合同校验未通过");
    const action = toolCallToCalendarAction(validation.call);
    expect(normalizeDecision(action)).toEqual({ ok: true, action });
    expect(action).toMatchObject({
      type: "create_and_clarify",
      events: [{ title: "sally", startTime: "18:00" }],
      clarification: { missing: ["startTime"], createDraft: { title: "fanyu", date: "2026-10-08" } },
    });
    expect(action).not.toHaveProperty("clarification.createDraft.startTime");
  });

  it.each([undefined, "下午", "晚上7点"])("rejects unsupported explicit-event time evidence %s", (evidence) => {
    const call = mixedCall();
    if (evidence === undefined) Reflect.deleteProperty(call.arguments.events[0], "startTimeEvidence");
    else call.arguments.events[0].startTimeEvidence = evidence;
    expect(validateToolCall(call, { sourceText })).toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it("checks every event rather than accepting one valid event for the whole batch", () => {
    const call = mixedCall();
    call.arguments.events.push({ title: "虚构", date: "2026-10-08", startTime: "15:00", startTimeEvidence: "下午" });
    expect(validateToolCall(call, { sourceText })).toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it.each([
    { missing: ["title"] },
    { missing: ["date", "startTime", "title"] },
    { missing: [] },
    { missing: ["startTime", "startTime"] },
    { missing: ["date"] },
    { createDraft: { title: "fanyu", date: "2026-10-08", startTime: "15:00" } },
    { createDraft: { title: "fanyu", date: "2026-10-08", startTime: null } },
    { createDraft: { title: "fanyu", date: "2026-10-08", endTime: "16:00" } },
    { createDraft: { title: "fanyu", date: "2026-10-08", startTimeEvidence: "下午" } },
    { createDraft: { date: "2026-10-08" } },
    { createDraft: { title: "fanyu", date: "2026-02-30" } },
    { createDraft: { title: "fanyu" } },
    { createDraft: { title: "fanyu", date: "2026-10-08", autoCreate: true } },
    { question: "" },
    { autoCreate: true },
  ])("rejects invalid clarification in both tool and internal contracts: %j", (patch) => {
    const call = mixedCall();
    const clarification = { ...call.arguments.clarification, ...patch };
    expect(validateToolCall({ ...call, arguments: { ...call.arguments, clarification } }, { sourceText }).ok).toBe(false);
    const internal = normalizeDecision({ type: "create_and_clarify", events: call.arguments.events, clarification });
    expect(internal.ok && internal.action.type).toBe("clarify");
  });

  it("allows missing both date and start time without inventing either", () => {
    const call = mixedCall();
    const clarification = { question: "fanyu 哪天、几点开始？", missing: ["date", "startTime"], createDraft: { title: "fanyu" } };
    const validated = validateToolCall({ ...call, arguments: { ...call.arguments, clarification } }, { sourceText });
    expect(validated.ok).toBe(true);
    if (validated.ok) expect(normalizeDecision(toolCallToCalendarAction(validated.call))).toMatchObject({ ok: true, action: { type: "create_and_clarify", clarification: { ...clarification, question: "这个日程是哪天几点？" } } });
  });

  it("allows a date-only question with evidenced known start time", () => {
    const call = mixedCall();
    const clarification = { question: "fanyu 哪天？", missing: ["date"], createDraft: { title: "fanyu", startTime: "15:00", startTimeEvidence: "下午3点" } };
    const input = { ...call, arguments: { ...call.arguments, clarification } };
    expect(validateToolCall(input, { sourceText: `${sourceText}\nfanyu 下午3点` }).ok).toBe(true);
    expect(validateToolCall(input, { sourceText })).toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it.each([
    { events: [] },
    { events: Array.from({ length: 6 }, () => mixedCall().arguments.events[0]) },
    { events: [{ title: "sally", date: "2026-10-08" }] },
  ])("rejects invalid event arrays $events internally too", ({ events }) => {
    const call = mixedCall();
    expect(validateToolCall({ ...call, arguments: { ...call.arguments, events } }, { sourceText }).ok).toBe(false);
    const internal = normalizeDecision({ type: "create_and_clarify", events, clarification: call.arguments.clarification });
    expect(internal.ok && internal.action.type).toBe("clarify");
  });

  it.each([
    { startTime: "08:00", startTimeEvidence: "18:00", text: "18:00sally" },
    { startTime: "06:00", startTimeEvidence: "晚上6点", text: "晚上6点sally" },
    { startTime: "18:00", startTimeEvidence: "晚上6点半", text: "晚上6点半sally" },
    { startTime: "18:00", startTimeEvidence: "晚上6点30", text: "晚上6点30sally" },
  ])("rejects time evidence with a different hour or minute: %j", ({ startTime, startTimeEvidence, text }) => {
    const call = mixedCall();
    Object.assign(call.arguments.events[0], { startTime, startTimeEvidence });
    expect(validateToolCall(call, { sourceText: text })).toMatchObject({ ok: false, reason: "guard_rejected" });
  });

  it("rejects extra arguments, event properties and wrong field types", () => {
    const call = mixedCall();
    for (const argumentsValue of [
      { ...call.arguments, autoCreate: true },
      { ...call.arguments, events: [{ ...call.arguments.events[0], recurrence: { frequency: "daily" } }] },
      { ...call.arguments, events: [{ ...call.arguments.events[0], reminderAtStart: "true" }] },
      { ...call.arguments, events: [{ ...call.arguments.events[0], location: 42 }] },
    ]) expect(validateToolCall({ ...call, arguments: argumentsValue }, { sourceText }).ok).toBe(false);
    expect(validateToolCall({ ...call, success: true }, { sourceText }).ok).toBe(false);
  });

  it("runs model adaptation through normalizeDecision without creating pending state early", async () => {
    const state = createShortTermStateStore();
    const decisionClient = createModelDecisionClient({ model: "mock", transport: async () => ({ content: JSON.stringify(mixedCall()) }) });
    const result = await runDecisionLoop({ message: { id: "mixed", text: sourceText }, state, decisionClient, now: "2026-10-02T04:00:00Z", timezone: "Asia/Shanghai" });
    expect(result).toMatchObject({ ok: true, action: { type: "create_and_clarify" } });
    expect(state.snapshot()).not.toHaveProperty("pending_clarification");
  });

  it.each([
    ["2026-10-02T04:00:00Z", "2026-10-08"],
    ["2026-10-08T09:00:00Z", "2026-10-08"],
    ["2026-10-08T11:00:00Z", "2026-10-15"],
    ["2026-12-31T11:00:00Z", "2027-01-07"],
  ])("builds a current-date mixed example at %s", (now, date) => {
    const prompt = buildModelDecisionMessages({ text: sourceText, state: {}, now, timezone: "Asia/Shanghai" })[0].content;
    const line = prompt.split("\n").find((item) => item.startsWith("混合创建和追问示例"));
    expect(line).toContain(`"date":"${date}"`);
    expect(line).toContain('"title":"sally"');
    expect(line).toContain('"notes":"下午"');
    expect(line).not.toContain('"startTime":"15:00"');
    expect(prompt).toContain("缺少开始时间本身不代表授权推荐");
  });
});
