// 受控路由资源限制回归：隔离业务执行，验证有界历史、排队和真实完成事实。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createControlledShadowRoute, type ControlledShadowRouteDependencies } from "../src/agent-api/controlled-shadow-route.js";
import { handleCalendarAgentRequest, type CalendarAgentResponse } from "../src/agent-api/index.js";
import { createShortTermStateStore } from "../src/state/index.js";

vi.mock("../src/agent-api/index.js", () => ({ handleCalendarAgentRequest: vi.fn() }));
const execute = vi.mocked(handleCalendarAgentRequest);

// 控制正在执行的请求，避免依赖模型或真实时间。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// 业务层被隔离，依赖仍保持公开类型兼容。
function makeRoute(overrides: Partial<ControlledShadowRouteDependencies> = {}) {
  return createControlledShadowRoute({
    expectedSecret: "test",
    state: createShortTermStateStore(),
    decisionClient: { decide: async () => ({ type: "list_events", date: "2026-10-01" }) },
    calendar: {
      createEvent: async () => ({ ok: false, code: "api_error", message: "未使用" }),
      listEvents: async () => ({ ok: true, data: [] }),
      updateEvent: async () => ({ ok: false, code: "api_error", message: "未使用" }),
      deleteEvent: async ({ eventId }) => ({ ok: true, data: { eventId } }),
    },
    ...overrides,
  });
}

// 为每条消息保留独立编号。
function message(id: string) {
  return { secret: "test", text: "查今天日程", messageId: id, requestId: `req_${id}` };
}

const success: CalendarAgentResponse = { ok: true, reply: "已完成", actionType: "list_events", requestId: "result" };

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue(success);
});

describe("controlled route resource limits", () => {
  it("bounds injected history and evicts oldest completed IDs", async () => {
    const seenMessageIds = new Set(["old", "kept"]);
    const route = makeRoute({ seenMessageIds, maxSeenMessageIds: 1 });
    expect([...seenMessageIds]).toEqual(["kept"]);
    expect((await route(message("kept"))).ok).toBe(false);
    await route(message("new"));
    expect([...seenMessageIds]).toEqual(["new"]);
    expect((await route(message("old"))).ok).toBe(true);
    expect(seenMessageIds.size).toBe(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("rejects overflow immediately and restores capacity after completion", async () => {
    const gate = deferred<CalendarAgentResponse>();
    execute.mockReturnValueOnce(gate.promise);
    const seenMessageIds = new Set<string>();
    const route = makeRoute({ maxPendingRequests: 2, seenMessageIds });
    const first = route(message("first"));
    const second = route(message("second"));
    expect(await route(message("third"))).toMatchObject({ ok: false, actionType: "queue_full", requestId: "req_third" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(seenMessageIds.size).toBe(0);
    gate.resolve(success);
    await Promise.all([first, second]);
    expect((await route(message("third"))).ok).toBe(true);
    expect(execute.mock.calls.map(([input]) => input.messageId)).toEqual(["first", "second", "third"]);
  });

  it("preserves pending duplicate facts even when completed history is evicted", async () => {
    const gate = deferred<CalendarAgentResponse>();
    execute.mockReturnValueOnce(gate.promise);
    const seenMessageIds = new Set<string>();
    const route = makeRoute({ maxSeenMessageIds: 1, maxPendingRequests: 4, seenMessageIds });
    const requests = ["active", "next", "last", "active"].map((id) => route(message(id)));
    await Promise.resolve();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(seenMessageIds.has("active")).toBe(false);
    gate.resolve(success);
    const results = await Promise.all(requests);
    expect(results[3]).toMatchObject({ ok: true, actionType: "replayed",reply:results[0].reply });
    expect(results[3]).not.toHaveProperty("calendarChanged");
    expect(execute).toHaveBeenCalledTimes(3);
    expect([...seenMessageIds]).toEqual(["last"]);
  });

  it("pins a completed ID already admitted behind a newer request", async () => {
    const route = makeRoute({ maxSeenMessageIds: 1 });
    await route(message("done"));
    const results = await Promise.all([route(message("new")), route(message("done"))]);
    expect(results[1]).toMatchObject({ ok: true, actionType: "replayed",reply:success.reply });
    expect(results[1]).not.toHaveProperty("calendarChanged");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("deduplicates partial success without reporting full success", async () => {
    const partial = { ...success, ok: false, calendarChanged: true, reply: "部分写入成功" };
    execute.mockResolvedValueOnce(partial);
    const seenMessageIds = new Set<string>();
    const route = makeRoute({ seenMessageIds });
    expect(await route(message("partial"))).toEqual(partial);
    expect((await route(message("partial"))).ok).toBe(false);
    expect(seenMessageIds.has("partial")).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("allows a queued retry after a response with no successful write", async () => {
    execute.mockResolvedValueOnce({ ...success, ok: false });
    const route = makeRoute();
    const results = await Promise.all([route(message("retry")), route(message("retry"))]);
    expect(results.map((result) => result.ok)).toEqual([false, true]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("releases capacity and dedup tracking after a thrown error", async () => {
    execute.mockRejectedValueOnce(new Error("offline"));
    const seenMessageIds = new Set<string>();
    const route = makeRoute({ maxPendingRequests: 1, seenMessageIds });
    await expect(route(message("retry"))).rejects.toThrow("offline");
    expect(seenMessageIds.size).toBe(0);
    expect((await route(message("retry"))).ok).toBe(true);
  });

  it("rejects wrong secrets without occupying the queue or poisoning dedup", async () => {
    const route = makeRoute({ maxPendingRequests: 1 });
    const rejected = route({ ...message("same"), secret: "wrong" });
    const accepted = route(message("same"));
    expect(await rejected).toMatchObject({ ok: false, actionType: "rejected" });
    expect((await accepted).ok).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, NaN, Infinity, 1.5])("rejects invalid capacity %s", (limit) => {
    expect(() => makeRoute({ maxPendingRequests: limit })).toThrow(RangeError);
    expect(() => makeRoute({ maxSeenMessageIds: limit })).toThrow(RangeError);
  });
});
