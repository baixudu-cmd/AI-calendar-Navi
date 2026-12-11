// 安排总览只读回归：合成日历、待办和方案覆盖范围、未知状态与事实隔离。
import { describe, it, expect, vi } from "vitest";
import { readAgenda } from "../src/dialogue/agenda.js";
import { createMemorySeedLiteStore } from "../src/seed-lite/index.js";
import type { ShortTermState } from "../src/state/index.js";

const now = "2026-10-30T00:00:00Z";
const query = { range: { startDate: "2026-11-02", endDate: "2026-11-08" } };

// 替身暴露写入调用计数，测试后确认读取没有改动来源。
function fixture(snapshot: ShortTermState = {}, events: any[] = []) {
  const update = vi.fn(), listEvents = vi.fn(async () => ({ ok: true as const, data: events }));
  return { state: { snapshot: () => structuredClone(snapshot), update } as any, calendar: { listEvents, createEvent: vi.fn(), updateEvent: vi.fn(), deleteEvent: vi.fn() } as any, now, query };
}

describe("安排事实聚合", () => {
  it("合并范围内日程和待办，单列未定期事项，过滤范围外及搁置项", async () => {
    const input = fixture({}, [{ id: "calendar_1", title: "跨日会议", start: "2026-11-01 23:30", end: "2026-11-02 00:30", busy: false, credentials: { token: "合成秘密" } }]);
    const store = createMemorySeedLiteStore([
      { seedId: "seed_in", title: "指定日待办", targetDate: "2026-11-03", deadline: "2026-11-06", durationMinutes: 20, priority: 1, preferredWindow: "morning" },
      { seedId: "seed_deadline", title: "截止日待办", deadline: "2026-11-04" },
      { seedId: "seed_no_date", title: "未定期", sourceText: "不应进入总览的原文" },
      { seedId: "seed_out", title: "范围外", targetDate: "2026-12-01" },
      { seedId: "seed_shelved", title: "搁置", status: "shelved" },
    ]);
    const result = await readAgenda({ ...input, seedStore: store });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos.map(item => item.id)).toEqual(["seed_in", "seed_deadline"]);
    expect(result.todos[0]).toMatchObject({ targetDate: "2026-11-03", deadline: "2026-11-06", durationMinutes: 20, status: "unscheduled" });
    expect(result.undatedTodos).toMatchObject([{ id: "seed_no_date", dateStatus: "undated", status: "unscheduled" }]);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].busy).toBe(false);
    expect(result.coverage).toMatchObject({ range: query.range, timezone: "Asia/Shanghai", readAt: now, calendar: "complete", todos: "complete", todoSource: "store" });
    expect(JSON.stringify(result)).not.toContain("合成秘密");
    expect(JSON.stringify(result)).not.toContain("不应进入总览的原文");
    expect(input.state.update).not.toHaveBeenCalled();
    expect(input.calendar.createEvent).not.toHaveBeenCalled();
    expect(await store.list()).toHaveLength(5);
  });

  it("未确认候选保持互斥，不与真实占用合并", async () => {
    const input = fixture({ pending_schedule: { date: "2026-11-03", options: [1, 2].map(optionNumber => ({ optionNumber, items: [{ itemNumber: 1, title: "合成候选", date: "2026-11-03", startTime: optionNumber === 1 ? "09:00" : "14:00", endTime: optionNumber === 1 ? "10:00" : "15:00", durationMinutes: 60 }] })) } });
    const result = await readAgenda(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events).toEqual([]);
    expect(result.pending.proposals).toMatchObject([{ optionNumber: 1, status: "unconfirmed", occupied: false }, { optionNumber: 2, status: "unconfirmed", occupied: false }]);
    expect(result.pending.proposalOptionsMutuallyExclusive).toBe(true);
  });

  it.each(["draft", "executing", "uncertain"] as const)("方案%s独立返回确认资格与写入未知事实", async status => {
    const input = fixture({ pending_plan: { id: "plan_fixture", status, createdAt: now, expiresAt: Date.parse(now) + 86400000, startDate: "2026-11-02", endDate: "2026-11-08", tasks: [], assumptions: [], settings: {}, completedCount: status === "draft" ? 0 : 1, unscheduled: [{ taskId: "task_2", title: "还没排的任务", reason: "时段不足" }], items: [{ taskId: "task_1", title: "方案事项", date: "2026-11-03", startTime: "09:00", endTime: "10:00", durationMinutes: 60, partNumber: 1, partCount: 1 }] } });
    const result = await readAgenda(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events).toEqual([]);
    expect(result.pending.plan).toMatchObject({ status, confirmationAllowed: status === "draft", expired: false });
    expect(result.pending.plan?.items[0].occupied).toBe(status === "draft" ? false : "unknown");
    expect(result.pending.plan?.unscheduled).toHaveLength(1);
  });

  it("待补事项不假装已创建", async () => {
    const input = fixture({ conversation_context: { version: 1, turns: [], partial: false, pending: [{ id: "ctx_1", question: "几点", missing: ["startTime"], sourceText: "合成草案", draft: { title: "缺时间事项", date: "2026-11-03" } }] } });
    const result = await readAgenda(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending.clarifications).toMatchObject([{ id: "ctx_1", date: "2026-11-03", status: "unconfirmed", occupied: false }]);
    expect(result.events).toEqual([]);
  });

  it("按照注入的读取时刻判断方案过期，并保留真实查询时区", async () => {
    const input = fixture({ pending_plan: { id: "plan_expired", status: "draft", createdAt: now, expiresAt: Date.parse(now) - 1, startDate: "2026-11-02", endDate: "2026-11-08", tasks: [], assumptions: [], settings: {}, completedCount: 0, unscheduled: [], items: [] } });
    const result = await readAgenda({ ...input, timezone: "Asia/Tokyo" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pending.plan).toMatchObject({ expired: true, confirmationAllowed: false });
    expect(result.coverage.timezone).toBe("Asia/Tokyo");
  });

  it("安排总览超过31天时在读取前拒绝", async () => {
    const input = fixture();
    const range = { startDate: "2026-01-01", endDate: "2026-12-31" };
    const result = await readAgenda({ ...input, query: { range } });
    expect(result.ok).toBe(false);
    expect(input.calendar.listEvents).not.toHaveBeenCalled();
  });

  it("仅有状态快照时返回已知待办，但不宣称完整收件箱", async () => {
    const result = await readAgenda(fixture({ seed_items: [{ seedId: "seed_snapshot", title: "已知快照", targetDate: "2026-11-03" }] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos).toHaveLength(1);
    expect(result.coverage).toMatchObject({ todos: "unavailable", todoSource: "state-snapshot" });
  });

  it("缺结束时间只保留开始事实，不补造跨日占用", async () => {
    const result = await readAgenda(fixture({}, [{ id: "point_previous", title: "上日未知时长", start: "2026-11-01 23:30" }, { id: "point_today", title: "本周未知时长", start: "2026-11-03 09:00" }]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events).toEqual([{ id: "point_today", title: "本周未知时长", start: "2026-11-03 09:00" }]);
  });

  it("日历读取失败不返回半份安排或伪造空日历", async () => {
    const input = fixture();
    input.calendar.listEvents = vi.fn(async () => ({ ok: false, message: "合成来源错误与敏感细节" }));
    const result = await readAgenda(input);
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("events");
    expect(JSON.stringify(result)).not.toContain("敏感细节");
  });

  it.each([{ range: { startDate: "2026-02-30", endDate: "2026-03-01" } }, { range: { startDate: "2026-11-08", endDate: "2026-11-02" } }, { date: "2026-11-03", range: query.range }])("非法或矛盾范围在读取前拒绝 %#", async invalid => {
    const input = fixture();
    expect((await readAgenda({ ...input, query: invalid })).ok).toBe(false);
    expect(input.calendar.listEvents).not.toHaveBeenCalled();
  });

  it("无效待办约束不能悄悄降成缺省值", async () => {
    const result = await readAgenda({ ...fixture(), seedStore: { list: async () => [{ seedId: "seed_bad", title: "非法待办", priority: 8 }] } as any });
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("todos");
  });
});
