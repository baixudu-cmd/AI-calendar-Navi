// 排期和提醒能力回归：仅使用内存日历与工具合同，不调用模型或真实服务。
import { describe, it, expect } from "vitest";
import { proposeSchedule } from "../src/scheduler/index.js";
import { validateToolCall } from "../src/tool-contract/validator.js";
import { toolCallToCalendarAction } from "../src/tool-contract/adapter.js";
import { normalizeDecision } from "../src/contract/index.js";
import { normalizeLeadMinutes, buildWechatReminderJobs } from "../src/wechat-reminder/index.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";
import type { FeishuCalendarEvent } from "../src/calendar/feishu/types.js";

const date = "2026-10-30";

// 预览只允许读取内存里的日程，任何写入都让测试失败。
function calendar(events: FeishuCalendarEvent[]): CalendarAdapter {
  return {
    async listEvents() { return { ok: true, data: events }; },
    async createEvent() { throw new Error("排期预览不应创建日程"); },
    async updateEvent() { throw new Error("排期预览不应修改日程"); },
    async deleteEvent() { throw new Error("排期预览不应删除日程"); },
  };
}

// 通过真实排期入口取得首个推荐位，避免只测试内部判断。
async function schedule(events: FeishuCalendarEvent[]) {
  return proposeSchedule({ calendar: calendar(events), date, items: [{ title: "待安排事项", durationMinutes: 60 }], optionCount: 1 });
}

describe("空闲事件不占用推荐时间", () => {
  it.each([
    { id: "timed-free", title: "仅记录", start: `${date} 09:00`, end: `${date} 18:00`, busy: false },
    { id: "all-day-free", title: "全天记录", start: date, end: "2026-10-31", busy: false },
    { id: "cross-day-free", title: "跨日记录", start: "2026-10-29 23:30", end: `${date} 18:00`, busy: false },
  ])("忽略 $id 并推荐09:00", async event => {
    const result = await schedule([event]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pendingSchedule.options[0].items[0].startTime).toBe("09:00");
  });

  it.each([true, undefined])("busy=%s仍占用工作时间", async busy => {
    const result = await schedule([{ id: "busy", title: "已占用", start: `${date} 09:00`, end: `${date} 18:00`, busy }]);
    expect(result.ok).toBe(false);
  });

  it("忽略空闲记录时仍避开同一时段的真实会议", async () => {
    const result = await schedule([{ id: "free", title: "记录", start: `${date} 09:00`, end: `${date} 18:00`, busy: false }, { id: "busy", title: "会议", start: `${date} 09:00`, end: `${date} 10:00`, busy: true }]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pendingSchedule.options[0].items[0].startTime).toBe("10:00");
  });
});

describe("单独切换到点提醒", () => {
  it("工具合同和内部合同都保留单独reminderAtStart补丁", () => {
    const validated = validateToolCall({ toolName: "calendar.update_event", arguments: { target: { kind: "last_event" }, patch: { reminderAtStart: true } } });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const action = toolCallToCalendarAction(validated.call);
    const normalized = normalizeDecision(action);
    expect(normalized.ok).toBe(true);
    if (normalized.ok) expect(normalized.action).toMatchObject({ type: "update_event", patch: { reminderAtStart: true } });
  });

  it("内部动作入口也允许仅修改到点提醒", () => {
    const normalized = normalizeDecision({ type: "update_event", target: { kind: "last_event", eventId: "fixture-event" }, patch: { reminderAtStart: true } });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) expect(normalized.action).toMatchObject({ type: "update_event", patch: { reminderAtStart: true } });
  });

  it("组合修改中的到点提醒补丁不影响新增事项的时间证据", () => {
    const validated = validateToolCall({ toolName: "calendar.update_and_create_events", arguments: { updates: [{ target: { kind: "last_event" }, patch: { reminderAtStart: true } }], events: [{ title: "新会议", date, startTime: "14:00", startTimeEvidence: "下午2点" }] } }, { sourceText: "原会议到点提醒我，10月30日下午2点再开新会议" });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const normalized = normalizeDecision(toolCallToCalendarAction(validated.call));
    expect(normalized.ok).toBe(true);
    if (normalized.ok) expect(normalized.action).toMatchObject({ type: "update_and_create_events", updates: [{ patch: { reminderAtStart: true } }] });
  });

  it.each([false, "true", 1])("无效或关闭标记%s不会成为空补丁的执行依据", reminderAtStart => {
    const result = validateToolCall({ toolName: "calendar.update_event", arguments: { target: { kind: "last_event" }, patch: { reminderAtStart } } });
    expect(result.ok).toBe(false);
  });

  it("数字0继续表示关闭提醒，不与到点提醒混淆", () => {
    const result = validateToolCall({ toolName: "calendar.update_event", arguments: { target: { kind: "last_event" }, patch: { reminderMinutes: 0 } } });
    expect(result.ok).toBe(true);
    const event = { id: "fixture", title: "会议", start: `${date} 14:00` };
    expect(buildWechatReminderJobs(event, normalizeLeadMinutes(0))).toEqual([]);
    expect(buildWechatReminderJobs(event, [], { leadSource: "at_start" })).toMatchObject([{ leadMinutes: 0, leadSource: "at_start" }]);
  });
});
