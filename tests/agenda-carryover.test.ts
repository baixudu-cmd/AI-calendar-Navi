// 延续待办只用合成数据核对范围与事实标记，不读真实日历或提醒队列。
import { describe, it, expect } from "vitest";
import { readAgenda } from "../src/dialogue/agenda.js";
import { projectDialogueFacts } from "../src/dialogue/reply-facts.js";
import { createMemorySeedLiteStore, type SeedLiteItem } from "../src/seed-lite/index.js";
import { createShortTermStateStore } from "../src/state/index.js";
import type { DialogueReplyInput } from "../src/dialogue/reply-types.js";

const now = "2026-10-31T00:00:00Z";
const range = { startDate: "2026-11-02", endDate: "2026-11-08" };

// 真实读取的替身只返回空日历，所有待办来自各用例独立内存存储。
async function agenda(items: SeedLiteItem[], queryRange = range) {
  return readAgenda({ query: { range: queryRange }, calendar: { listEvents: async () => ({ ok: true, data: [] }) } as any, state: createShortTermStateStore(), seedStore: createMemorySeedLiteStore(items), now });
}

// 回复层同样根据实际查询起日计算延续标记，不信任上游随意追加的字段。
function reply(items: SeedLiteItem[], queryRange = range) {
  const input: DialogueReplyInput = { request: "合成总览", now, timezone: "Asia/Shanghai", actionTypes: ["review_agenda"], operations: [], events: [], writes: [], queries: [{ query: { range: queryRange }, ok: true, complete: true, readAt: now, eventIds: [], purpose: "answer" }], todos: items, todoCoverage: "complete", state: {}, fallbackReply: "" };
  return projectDialogueFacts(input);
}

describe("延续事项进入总览和回复事实", () => {
  it.each([
    { label: "过去截止日", dateFields: { deadline: "2026-10-30" } },
    { label: "过去原定日", dateFields: { targetDate: "2026-10-29" } },
    { label: "跨年原定日", dateFields: { targetDate: "2025-12-31" } },
  ])("$label尚未完成时保留并标记延续", async ({ dateFields }) => {
    const item = { seedId: "seed_carry", title: "仍需处理", durationMinutes: 30, ...dateFields };
    const result = await agenda([item]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos).toMatchObject([{ id: item.seedId, ...dateFields, carriedOver: true, status: "unscheduled", durationMinutes: 30 }]);
    expect(result.undatedTodos).toEqual([]);
    expect(result.coverage.range).toEqual(range);
    expect(reply([item]).todos).toMatchObject([{ ...dateFields, carriedOver: true, occupied: false }]);
  });

  it("未来才到期且不在查询范围的任务仍排除", async () => {
    const items = [{ seedId: "seed_target_future", title: "下个月处理", targetDate: "2026-12-01" }, { seedId: "seed_deadline_future", title: "下个月截止", deadline: "2026-12-02" }];
    const result = await agenda(items);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos).toEqual([]);
    expect(result.undatedTodos).toEqual([]);
    expect(reply(items).todos).toEqual([]);
  });

  it("同日和范围内事项正常保留，不冒充延续事项", async () => {
    const items = [{ seedId: "seed_today", title: "本周处理", targetDate: range.startDate }, { seedId: "seed_deadline", title: "本周截止", deadline: range.endDate }];
    const result = await agenda(items);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos).toHaveLength(2);
    expect(result.todos.every(item => item.carriedOver === undefined)).toBe(true);
    expect(reply(items).todos.every(item => item.carriedOver === undefined)).toBe(true);
  });

  it("未来查询中的延续日期仍保留原值，不新增今天已逾期的断言", async () => {
    const item = { seedId: "seed_relative_future", title: "本周截止事项", deadline: "2026-11-03" };
    const futureRange = { startDate: "2026-11-09", endDate: "2026-11-15" };
    const result = await agenda([item], futureRange);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos).toMatchObject([{ deadline: "2026-11-03", carriedOver: true }]);
    expect(result.todos[0]).not.toHaveProperty("overdue");
    expect(reply([item], futureRange).todos).toMatchObject([{ deadline: "2026-11-03", carriedOver: true }]);
  });

  it("搁置和已经完成的事项不会从历史日期复活", async () => {
    const store = createMemorySeedLiteStore([{ seedId: "seed_shelved", title: "搁置事项", deadline: "2026-10-01", status: "shelved" }, { seedId: "seed_done", title: "完成事项", targetDate: "2026-10-02" }]);
    await store.complete(["seed_done"]);
    const items = await store.list(), result = await agenda(items);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos).toEqual([]);
    expect(reply(items).todos).toEqual([]);
  });

  it("过去的提醒记录不被单独当作未完成待办或送达证明", async () => {
    const items = [{ seedId: "seed_reminder_old", title: "旧提醒", reminderAt: "2026-10-29 09:00" }, { seedId: "seed_reminder_carry", title: "待办含提醒记录", targetDate: "2026-10-29", reminderAt: "2026-10-29 09:00" }];
    const result = await agenda(items);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.todos).toMatchObject([{ id: "seed_reminder_carry", carriedOver: true, reminderAt: "2026-10-29 09:00" }]);
    expect(result.todos).toHaveLength(1);
    expect(reply(items).todos).toMatchObject([{ title: "待办含提醒记录", reminderAt: "2026-10-29 09:00", carriedOver: true, occupied: false }]);
    expect(JSON.stringify(result)).not.toContain("delivered");
  });

  it("伪造延续标记不能把未来无关事项塞入当前范围", async () => {
    const item = { seedId: "seed_forged", title: "未来事项", targetDate: "2026-12-01", carriedOver: true };
    const result = await agenda([item]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.todos).toEqual([]);
    expect(reply([item]).todos).toEqual([]);
  });
});
