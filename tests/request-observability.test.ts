// 请求统计只保留耗时和工具结果，日志失败不能改变日历事实。
import { describe, expect, it, vi } from "vitest";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { createShortTermStateStore } from "../src/state/index.js";

// 使用只读假动作，防止测试产生任何外部副作用。
function route(logRequest: Parameters<typeof createControlledShadowRoute>[0]["logRequest"], fail = false) {
  const decide=vi.fn(async () => { if (fail) throw new Error("private-message"); return { type: "list_events", date: "2026-10-08" }; });
  const listEvents=vi.fn(async()=>({ok:true as const,data:[]}));
  const handle=createControlledShadowRoute({
    expectedSecret: "private-secret", state: createShortTermStateStore(), logRequest,
    decisionClient: { decide },
    calendar: {
      listEvents,
      createEvent: async () => { throw new Error("不创建"); },
      updateEvent: async () => { throw new Error("不修改"); },
      deleteEvent: async () => { throw new Error("不删除"); },
    },
  });
  return Object.assign(handle,{decide,listEvents});
}

describe("request observability", () => {
  it("records successful requests and duplicate replays without private content", async () => {
    const log = vi.fn();
    const handle = route(log);
    const input = { secret: "private-secret", text: "private-message", messageId: "private-id" };
    await handle(input);
    await handle(input);
    expect(log.mock.calls.map(c => c[0].actionType)).toEqual(["list_events", "replayed"]);
    expect(log.mock.calls[0][0]).toEqual({ event: "navi_request", elapsedMs: expect.any(Number), queueMs: expect.any(Number), ok: true, calendarChanged: false, actionType: "list_events" });
    expect(handle.decide).toHaveBeenCalledTimes(1);
    expect(handle.listEvents).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[1][0]).toMatchObject({ok:true,calendarChanged:false,actionType:"replayed"});
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
  });
  it("reports unexpected failure without persisting the exception body", async () => {
    const log = vi.fn();
    const result=await route(log, true)({ secret: "private-secret", text: "private-message" });
    expect(result).toMatchObject({ok:false,actionType:'rejected'});
    expect(result.reply).toContain('暂时没能整理');
    expect(result.calendarChanged).not.toBe(true);
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ actionType: "rejected", ok: false,calendarChanged:false }));
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
  });
  it("preserves the original success when the logger fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await route(() => { throw new Error("private-log-error"); })({ secret: "private-secret", text: "private-message" });
      expect(result.ok).toBe(true);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private-");
    } finally { warn.mockRestore(); }
  });
});
