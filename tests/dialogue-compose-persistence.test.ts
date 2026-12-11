// 组合追问的保存门禁：使用脚本化输出和内存日历，不调用真实模型、日历或微信。
import { describe, it, expect } from "vitest";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { createModelDecisionClient } from "../src/decision/model/client.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { createMemorySeedLiteStore } from "../src/seed-lite/index.js";

const now = "2026-10-31T00:00:00Z";
const read = { toolName: "calendar.list_events", arguments: { date: "2026-11-02" } };
const draft = { title: "合成事项", date: "2026-11-02", startTime: "09:00", endTime: "10:00", startTimeEvidence: "9点" };
const clarify = { toolName: "assistant.clarify", arguments: { missing: ["startTime"], createDraft: draft } };

// 保存回调仅保存内存快照，记录执行顺序供断言。
function fixture(steps: unknown[], canSave: boolean) {
  const state = createShortTermStateStore(), seedStore = createMemorySeedLiteStore(), events: any[] = [], order: string[] = [];
  const output = { toolName: "assistant.compose_turn", arguments: { steps } };
  const decisionClient = createModelDecisionClient({ model: "fixture-only", transport: async () => ({ content: JSON.stringify(output) }) });
  const calendar: any = {
    listEvents: async () => { order.push("read"); return { ok: true, data: [] }; },
    createEvent: async (event: any) => { order.push("create"); const created = { id: "fixture_" + events.length, title: event.title, start: event.date + " " + event.startTime, end: event.date + " " + event.endTime }; events.push(created); return { ok: true, data: created }; },
    updateEvent: async () => { throw new Error("禁止修改"); }, deleteEvent: async () => { throw new Error("禁止删除"); },
  };
  const route = createControlledShadowRoute({ expectedSecret: "fixture-only", state, seedStore, calendar, decisionClient, now, ...(canSave ? { saveInteractionState: async () => { order.push("save"); } } : {}) });
  const run = () => route({ secret: "fixture-only", text: "看看下周一安排，再记下周一9点合成事项", messageId: "compose_fixture" });
  return { state, seedStore, events, order, calendar, run };
}

describe("组合追问可能创建日程时先保存", () => {
  it.each([{ steps: [clarify] }, { steps: [read, clarify] }])("没有保存回调时不执行任何写入 %#", async ({ steps }) => {
    const f = fixture(steps, false);
    const result = await f.run();
    expect(result.ok).toBe(false);
    expect(f.events).toHaveLength(0);
    expect(f.order).toEqual([]);
  });

  it("有保存能力时先保存再创建，操作记录保留实际创建类型", async () => {
    const f = fixture([read, clarify], true);
    const result = await f.run();
    expect(result.ok).toBe(true);
    expect(f.events).toHaveLength(1);
    expect(f.order[0]).toBe("save");
    expect(f.order.indexOf("save")).toBeLessThan(f.order.indexOf("create"));
    expect(f.state.snapshot().turn_receipts?.[0]).toMatchObject({ status: "complete", completedCount: 2, operationCount: 2 });
    expect(f.state.snapshot().conversation_context?.turns.at(-1)?.operations?.map(op => op.type)).toEqual(["list_events", "create_event"]);
  });

  it("重启后的同消息在决策前被拒绝，完整草案不会再次创建", async () => {
    const f = fixture([clarify], true);
    await f.run();
    const restored = createShortTermStateStore(JSON.parse(JSON.stringify(f.state.snapshot())));
    let decisions = 0;
    const route = createControlledShadowRoute({ expectedSecret: "fixture-only", state: restored, calendar: f.calendar, decisionClient: { decide: async () => { decisions++; throw new Error("不应重新决策"); } }, now, saveInteractionState: async () => {} });
    const result = await route({ secret: "fixture-only", text: "同一条合成原文", messageId: "compose_fixture" });
    expect(result.actionType).toBe("rejected");
    expect(decisions).toBe(0);
    expect(f.events).toHaveLength(1);
  });

  it("confirmed草案继续等待确认，保存门禁不会替用户授权", async () => {
    const f = fixture([read, { toolName: "assistant.clarify", arguments: { missing: ["confirmed"], createDraft: draft } }], true);
    const result = await f.run();
    expect(result.ok).toBe(true);
    expect(f.events).toHaveLength(0);
    expect(f.state.snapshot().pending_clarification?.missing).toContain("confirmed");
    expect(f.state.snapshot().conversation_context?.pending[0].draft.title).toBe("合成事项");
  });

  it("待办步骤仍记录remember_todo，不用内部回执类型替代原动作", async () => {
    const f = fixture([{ toolName: "assistant.remember_todo", arguments: { title: "合成待办", autoSchedule: false } }, clarify], true);
    expect((await f.run()).ok).toBe(true);
    expect(f.state.snapshot().conversation_context?.turns.at(-1)?.operations?.map(op => op.type)).toEqual(["remember_todo", "create_event"]);
    expect(await f.seedStore.list()).toHaveLength(1);
  });
});
