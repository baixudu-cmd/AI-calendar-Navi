// 创建追问执行专属测试：注入模拟创建，不访问日历或发送消息。

import { describe, expect, it, vi } from "vitest";
import { executeCreateAndClarify } from "../src/agent-api/create-and-clarify.js";
import type { CalendarAgentResponse } from "../src/agent-api/types.js";
import type { CalendarAction } from "../src/contract/index.js";
import { createShortTermStateStore } from "../src/state/index.js";

const action: Extract<CalendarAction, { type: "create_and_clarify" }> = {
  type: "create_and_clarify",
  events: [{ title: "sally", date: "2026-10-08", startTime: "18:00" }],
  clarification: { question: "fanyu 周四下午几点开始？", missing: ["startTime"], createDraft: { title: "fanyu", date: "2026-10-08", notes: "下午" } },
};
const created: CalendarAgentResponse = {
  ok: true, reply: "已创建 sally。", actionType: "create_event", requestId: "test",
  calendarChanged: true, createdEvents: [{ title: "sally", date: "2026-10-08", startTime: "18:00" }],
};

describe("executeCreateAndClarify", () => {
  it("delegates single creation and saves the draft only after successful execution", async () => {
    const state = createShortTermStateStore();
    const executeCreate = vi.fn(async () => {
      expect(state.snapshot()).not.toHaveProperty("pending_clarification");
      state.update({ last_event: { eventId: "sally-id", title: "sally" } });
      return created;
    });
    const result = await executeCreateAndClarify({ action, state, executeCreate });
    expect(executeCreate).toHaveBeenCalledTimes(1);
    expect(executeCreate).toHaveBeenCalledWith({ type: "create_event", event: action.events[0] });
    expect(state.snapshot()).toMatchObject({ last_event: { eventId: "sally-id" }, pending_clarification: action.clarification });
    expect(result).toEqual({ ...created, actionType: "create_and_clarify", reply: "已创建 sally。\n\nfanyu 周四下午几点开始？" });
  });

  it("delegates multiple events as one existing batch action", async () => {
    const state = createShortTermStateStore();
    const events = [...action.events, { title: "电话", date: "2026-10-08", startTime: "20:00" }];
    const executeCreate = vi.fn(async () => ({ ...created, actionType: "create_events" }));
    await executeCreateAndClarify({ action: { ...action, events }, state, executeCreate });
    expect(executeCreate).toHaveBeenCalledTimes(1);
    expect(executeCreate).toHaveBeenCalledWith({ type: "create_events", events });
    expect(state.snapshot().pending_clarification).toEqual(action.clarification);
  });

  it.each([
    { ok: false, reply: "没有成功：日历不可用。", actionType: "create_event", requestId: "test" },
    { ok: true, reply: "发生冲突，尚未创建。", actionType: "create_conflict", requestId: "test" },
    { ok: false, reply: "已创建 sally；电话创建失败。", actionType: "create_events", requestId: "test", calendarChanged: true, createdEvents: created.createdEvents },
  ])("preserves failure or conflict facts without saving the new draft: %j", async (response) => {
    const pending = { question: "旧事项几点？", missing: ["startTime"], createDraft: { title: "旧事项" } };
    const state = createShortTermStateStore({ pending_clarification: pending });
    const result = await executeCreateAndClarify({ action, state, executeCreate: async () => response });
    expect(result).toBe(response);
    expect(state.snapshot().pending_clarification).toEqual(pending);
  });

  it("preserves successful write facts if saving clarification fails", async () => {
    const state = createShortTermStateStore();
    vi.spyOn(state, "update").mockImplementation(() => { throw new Error("模拟保存失败"); });
    const result = await executeCreateAndClarify({ action, state, executeCreate: async () => created });
    expect(result).toMatchObject({ ok: false, calendarChanged: true, createdEvents: created.createdEvents });
    expect(result.reply).toContain("已创建 sally");
    expect(result.reply).toContain("待补信息未能保存");
    expect(state.snapshot()).not.toHaveProperty("pending_clarification");
  });

  it("does not save clarification if the injected creation rejects", async () => {
    const state = createShortTermStateStore();
    await expect(executeCreateAndClarify({ action, state, executeCreate: async () => { throw new Error("模拟创建失败"); } })).rejects.toThrow("模拟创建失败");
    expect(state.snapshot()).not.toHaveProperty("pending_clarification");
  });
});
