// 排队退出检查：仅取消未开始的请求，已开始的日历操作保留真实结果。
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { createShortTermStateStore } from "../src/state/index.js";

// 显式放行业务执行，不依赖网络或真实日历。
function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}
afterEach(() => vi.restoreAllMocks());

// 第一条假动作暂停，用于制造真实排队；每次写入单独计数。
function fixture() {
  const started = gate(), finish = gate();
  const decide = vi.fn(async () => {
    if (decide.mock.calls.length === 1) { started.release(); await finish.promise; }
    return { type: "create_event", event: { title: "测试事项", date: "2026-10-09", startTime: "15:00" } };
  });
  const create = vi.fn(async () => ({ ok: true as const, data: { id: "test", title: "测试事项", start: "2026-10-09 15:00" } }));
  const handle = createControlledShadowRoute({
    state: createShortTermStateStore(), expectedSecret: "test", maxQueueWaitMs: 100, decisionClient: { decide },
    calendar: { createEvent: create, listEvents: async () => ({ ok: true, data: [] }), updateEvent: async () => { throw new Error("不用修改"); }, deleteEvent: async () => { throw new Error("不用删除"); } },
  });
  return { handle, decide, create, started, finish };
}

describe("queue expiry", () => {
  it("does not execute a disconnected request that was waiting in the queue", async () => {
    const f = fixture();
    const first = f.handle({ secret: "test", text: "明天下午3点事项", messageId: "first" });
    await f.started.promise;
    const controller = new AbortController();
    const second = f.handle({ secret: "test", text: "明天下午3点事项", messageId: "second", signal: controller.signal });
    controller.abort();
    f.finish.release();
    expect((await first).ok).toBe(true);
    expect(await second).toMatchObject({ ok: false, actionType: "queue_expired" });
    expect(f.decide).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledTimes(1);
  });
  it("does not start requests that waited beyond the queue limit", async () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture();
    const first = f.handle({ secret: "test", text: "明天下午3点事项", messageId: "first" });
    await f.started.promise;
    const second = f.handle({ secret: "test", text: "明天下午3点事项", messageId: "second" });
    now = 1100;
    f.finish.release();
    expect((await first).ok).toBe(true);
    expect(await second).toMatchObject({ ok: false, actionType: "queue_expired" });
    expect(f.create).toHaveBeenCalledTimes(1);
  });
  it("does not cancel an already started action when its connection is lost", async () => {
    const f = fixture();
    const controller = new AbortController();
    const result = f.handle({ secret: "test", text: "明天下午3点事项", signal: controller.signal });
    await f.started.promise;
    controller.abort();
    f.finish.release();
    expect(await result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.create).toHaveBeenCalledTimes(1);
  });
  it("preserves the completed duplicate fact even after queue expiry", async () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture();
    const first = f.handle({ secret: "test", text: "明天下午3点事项", messageId: "same" });
    await f.started.promise;
    const second = f.handle({ secret: "test", text: "明天下午3点事项", messageId: "same" });
    now = 1100;
    f.finish.release();
    const completed=await first;
    const replay=await second;
    expect(replay).toMatchObject({ok:true,actionType:"replayed",reply:completed.reply});
    expect(replay).not.toHaveProperty("calendarChanged");
    expect(f.decide).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledTimes(1);
  });
});
