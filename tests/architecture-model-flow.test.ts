// 完整链路回归：模型 JSON 经过两道合同和冲突检查，恢复追问后只写剩余事项。
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createModelDecisionClient } from "../src/decision/model/client.js";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { createFileInteractionState } from "../src/state/file-store.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";
import type { FeishuCalendarEvent } from "../src/calendar/feishu/types.js";

const text = "周四下午fanyu\n周四晚上6点sally";
const now = "2026-10-02T09:00:00+08:00";

// 模型输出明确事项和一个未定草稿，未定事项没有任何猜测时刻。
function mixedTool() {
  return {
    toolName: "calendar.create_and_clarify",
    arguments: {
      events: [{ title: "sally", date: "2026-10-08", startTime: "18:00", startTimeEvidence: "晚上6点" }],
      clarification: { question: "fanyu 周四下午几点？", missing: ["startTime"], createDraft: { title: "fanyu", date: "2026-10-08", notes: "下午" } },
    },
  };
}

// 日历只在隔离内存里写入，用于核对创建顺序和次数。
function fakeCalendar(events: FeishuCalendarEvent[] = []) {
  const create = vi.fn(async (event: Parameters<CalendarAdapter["createEvent"]>[0]) => {
    const result = { id: `fake_${events.length + 1}`, title: event.title, start: `${event.date} ${event.startTime}` };
    events.push(result);
    return { ok: true as const, data: result };
  });
  const calendar: CalendarAdapter = {
    createEvent: create,
    listEvents: async () => ({ ok: true, data: [...events] }),
    updateEvent: async () => ({ ok: false, code: "api_error", message: "未使用" }),
    deleteEvent: async ({ eventId }) => ({ ok: true, data: { eventId } }),
  };
  return { calendar, create, events };
}

describe("model contract workflow", () => {
  it("creates the explicit event, persists clarification and resumes after restart", async () => {
    const filename = join(await mkdtemp(join(tmpdir(), "navi-model-flow-")), "interaction.json");
    const firstState = await createFileInteractionState(filename);
    const fake = fakeCalendar();
    const first = createControlledShadowRoute({
      expectedSecret: "test", state: firstState.state, saveInteractionState: firstState.save, calendar: fake.calendar, now, timezone: "Asia/Shanghai",
      decisionClient: createModelDecisionClient({ model: "mock", transport: async () => ({ content: JSON.stringify(mixedTool()) }) }),
    });
    const response = await first({ text, secret: "test", messageId: "mixed" });
    expect(response).toMatchObject({ ok: true, actionType: "create_and_clarify", calendarChanged: true });
    expect(response.reply).toContain("sally");
    expect(response.reply).toContain("fanyu");
    expect(response.reply).toContain("10月8日");
    expect(response.reply).toContain("几点开始");
    expect(firstState.state.snapshot().pending_clarification?.createDraft).toMatchObject({title:"fanyu",date:"2026-10-08",notes:"下午"});
    expect(response.reply).not.toContain("可选时间");
    expect(fake.create).toHaveBeenCalledTimes(1);

    const restored = await createFileInteractionState(filename);
    const followup = createControlledShadowRoute({
      expectedSecret: "test", state: restored.state, saveInteractionState: restored.save, calendar: fake.calendar, now, timezone: "Asia/Shanghai",
      decisionClient: createModelDecisionClient({ model: "mock", transport: async (input) => {
        expect(input.messages[1].content).toContain("fanyu");
        return { content: JSON.stringify({ toolName: "calendar.create_event", arguments: { title: "fanyu", date: "2026-10-08", startTime: "15:00", startTimeEvidence: "下午3点", notes: "下午" } }) };
      } }),
    });
    expect((await followup({ text: "下午3点", secret: "test", messageId: "answer" })).ok).toBe(true);
    expect(fake.events.map(event => [event.title, event.start])).toEqual([["sally", "2026-10-08 18:00"], ["fanyu", "2026-10-08 15:00"]]);
    expect(restored.state.snapshot()).not.toHaveProperty("pending_clarification");
  });

  it("preserves conflict confirmation rather than writing or asking about another draft", async () => {
    const filename = join(await mkdtemp(join(tmpdir(), "navi-model-conflict-")), "interaction.json");
    const state = await createFileInteractionState(filename);
    const fake = fakeCalendar([{ id: "busy", title: "已有会议", start: "2026-10-08 18:00", end: "2026-10-08 19:00" }]);
    const route = createControlledShadowRoute({
      expectedSecret: "test", state: state.state, saveInteractionState: state.save, calendar: fake.calendar, now, timezone: "Asia/Shanghai",
      decisionClient: createModelDecisionClient({ model: "mock", transport: async () => ({ content: JSON.stringify(mixedTool()) }) }),
    });
    expect((await route({ text, secret: "test" })).actionType).toBe("create_conflict");
    expect(fake.create).not.toHaveBeenCalled();
    expect((await createFileInteractionState(filename)).state.snapshot()).toHaveProperty("pending_conflict");
    expect(state.state.snapshot()).not.toHaveProperty("pending_clarification");
  });

  it("rejects a model inventing a time before any calendar write", async () => {
    const filename = join(await mkdtemp(join(tmpdir(), "navi-model-invalid-")), "interaction.json");
    const state = await createFileInteractionState(filename);
    const fake = fakeCalendar();
    const call = mixedTool();
    call.arguments.events.push({ title: "fanyu", date: "2026-10-08", startTime: "15:00", startTimeEvidence: "下午" });
    const route = createControlledShadowRoute({
      expectedSecret: "test", state: state.state, calendar: fake.calendar, now,
      decisionClient: createModelDecisionClient({ model: "mock", transport: async () => ({ content: JSON.stringify(call) }) }),
    });
    expect((await route({ text, secret: "test" })).ok).toBe(false);
    expect(fake.create).not.toHaveBeenCalled();
    expect(state.state.snapshot()).not.toHaveProperty("pending_clarification");
  });
});
