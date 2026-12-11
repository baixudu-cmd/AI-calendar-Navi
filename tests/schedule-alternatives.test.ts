// 单日推荐转受约束预览：纯内存待办和日历核对长任务、拆分、不同日期与不可满足条件。
import { describe, it, expect } from "vitest";
import { executeScheduleProposal } from "../src/agent-api/schedule-flow.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { seedScheduleItem } from "../src/agent-api/todo-schedule-constraints.js";
import type { SeedLiteItem } from "../src/seed-lite/index.js";

const now = "2026-10-31T08:00:00+08:00", day = "2026-11-02";

// 写接口一旦触发就报错；候选与限制只保存在当前用例内存。
function fixture(seeds: SeedLiteItem[], events: any[] = [], failRead = false) {
  const state = createShortTermStateStore({ seed_items: seeds });
  let writes = 0, reads = 0;
  return { state, get reads() { return reads; }, get writes() { return writes; }, async run(action: any = { type: "propose_schedule", items: [] }) {
    return executeScheduleProposal({ action, state, now, timezone: "Asia/Shanghai", defaultDate: day, fallbackItems: seeds.map(seedScheduleItem), calendar: {
      listEvents: async () => { reads++; return failRead ? { ok: false, code: "network_error", message: "合成读取失败" } : { ok: true, data: events }; },
      createEvent: async () => { writes++; throw new Error("禁止写入"); }, updateEvent: async () => { writes++; throw new Error("禁止修改"); }, deleteEvent: async () => { writes++; throw new Error("禁止删除"); },
    } });
  } };
}

describe("复杂限制自动生成规划预览", () => {
  it.each([10, 300])("保留%s分钟，不把旧推荐不支持的用时改成60", async durationMinutes => {
    const f = fixture([{ seedId: "seed_duration", title: "合成任务", targetDate: day, durationMinutes, preferredWindow: "afternoon" }]);
    const result = await f.run();
    expect(result.ok).toBe(true);
    expect(result.actionType).toBe("plan_range");
    expect(f.state.snapshot().pending_plan?.tasks[0]).toMatchObject({ durationMinutes, preferredDate: day, preferredWindow: "afternoon" });
    expect(f.state.snapshot().pending_plan?.items.reduce((sum, item) => sum + item.durationMinutes, 0)).toBe(durationMinutes);
    expect(f.writes).toBe(0);
  });

  it("明确允许拆分时利用原日空档，不移动已有日程", async () => {
    const events = [{ id: "busy_1", title: "固定会议", start: day + " 11:00", end: day + " 13:00" }, { id: "busy_2", title: "固定电话", start: day + " 15:00", end: day + " 16:00" }];
    const before = structuredClone(events);
    const f = fixture([{ seedId: "seed_split", title: "长材料", targetDate: day, durationMinutes: 300, splitAllowed: true, minBlockMinutes: 30 }], events);
    const result = await f.run();
    expect(result.ok).toBe(true);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan.items.length).toBeGreaterThan(1);
    expect(plan.items.reduce((sum, item) => sum + item.durationMinutes, 0)).toBe(300);
    expect(plan.tasks[0]).toMatchObject({ splitAllowed: true, minBlockMinutes: 30, preferredDate: day });
    expect(events).toEqual(before);
    expect(f.writes).toBe(0);
  });

  it("各事项的上午下午分别保留，未知时长仍明确估算", async () => {
    const f = fixture([{ seedId: "seed_morning", title: "上午任务", targetDate: day, preferredWindow: "morning", durationMinutes: 30 }, { seedId: "seed_afternoon", title: "下午任务", targetDate: day, preferredWindow: "afternoon" }]);
    expect((await f.run()).ok).toBe(true);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan.items.find(item => item.taskId === "seed_morning")?.startTime! < "12:00").toBe(true);
    expect(plan.items.find(item => item.taskId === "seed_afternoon")?.startTime! >= "12:00").toBe(true);
    expect(plan.tasks.find(task => task.id === "seed_afternoon")).toMatchObject({ durationMinutes: 60, durationEstimated: true });
    expect(f.writes).toBe(0);
  });

  it("不同指定日只在最早至最晚范围生成预览", async () => {
    const f = fixture([{ seedId: "seed_first", title: "第一天任务", targetDate: day, durationMinutes: 30, priority: 3 }, { seedId: "seed_second", title: "第二天任务", targetDate: "2026-11-03", durationMinutes: 40, priority: 1 }]);
    const result = await f.run();
    expect(result.ok).toBe(true);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan).toMatchObject({ startDate: day, endDate: "2026-11-03" });
    expect(plan.tasks).toMatchObject([{ preferredDate: day, priority: 3 }, { preferredDate: "2026-11-03", priority: 1 }]);
    expect(plan.items.map(item => item.date)).toEqual([day, "2026-11-03"]);
    expect(f.writes).toBe(0);
  });

  it("没有范围授权时保留默认单日，不为600分钟任务扩成一周", async () => {
    const f = fixture([{ seedId: "seed_long", title: "超长任务", durationMinutes: 600, splitAllowed: false }]);
    const result = await f.run();
    expect(result.ok).toBe(false);
    expect(f.state.snapshot().pending_plan).toMatchObject({ startDate: day, endDate: day });
    expect(f.state.snapshot().pending_plan?.items).toEqual([]);
    expect(result.reply).toContain("尚未写入日历");
    expect(f.writes).toBe(0);
  });

  it("截止冲突保留原限制，给确认选项而不私自顺延", async () => {
    const f = fixture([{ seedId: "seed_deadline", title: "截止任务", targetDate: day, deadline: "2026-11-01", durationMinutes: 300, splitAllowed: false }]);
    const result = await f.run();
    expect(result.ok).toBe(false);
    expect(result.reply).toContain("截止");
    expect(result.reply).toContain("尚未写入日历");
    expect(f.state.snapshot().pending_plan?.tasks[0]).toMatchObject({ deadline: "2026-11-01", preferredDate: day, splitAllowed: false, durationMinutes: 300 });
    expect(f.state.snapshot().pending_plan?.items).toEqual([]);
    expect(f.writes).toBe(0);
  });

  it("未允许拆分时不拆，无法排下时明确给待确认选择", async () => {
    const f = fixture([{ seedId: "seed_whole", title: "一次做完", targetDate: day, durationMinutes: 300, splitAllowed: false }], [{ id: "busy_1", title: "固定会议", start: day + " 11:00", end: day + " 13:00" }, { id: "busy_2", title: "固定电话", start: day + " 15:00", end: day + " 16:00" }]);
    const result = await f.run();
    expect(result.ok).toBe(false);
    expect(f.state.snapshot().pending_plan?.tasks[0].splitAllowed).toBe(false);
    expect(f.state.snapshot().pending_plan?.items).toEqual([]);
    expect(result.reply).toContain("拆分");
    expect(result.reply).toContain("尚未写入日历");
    expect(f.writes).toBe(0);
  });

  it("正常旧推荐读取失败时不借转规划自动重查", async () => {
    const f = fixture([{ seedId: "seed_regular", title: "普通任务", durationMinutes: 30 }], [], true);
    expect((await f.run()).ok).toBe(false);
    expect(f.reads).toBe(1);
    expect(f.state.snapshot().pending_plan).toBeUndefined();
    expect(f.writes).toBe(0);
  });

  it("用户明确指定单日时不沿源日期扩大范围", async () => {
    const f = fixture([{ seedId: "seed_first", title: "第一项", targetDate: day, durationMinutes: 300 }, { seedId: "seed_second", title: "第二项", targetDate: "2026-11-03", durationMinutes: 30 }]);
    expect((await f.run({ type: "propose_schedule", date: "2026-11-04", items: [] })).ok).toBe(true);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan).toMatchObject({ startDate: "2026-11-04", endDate: "2026-11-04" });
    expect(plan.tasks.every(task => task.preferredDate === "2026-11-04")).toBe(true);
    expect(f.writes).toBe(0);
  });

  it("转预览后仍保留明确的开始下限，不提前到上午", async () => {
    const f = fixture([{ seedId: "seed_after", title: "下午开始", targetDate: day, durationMinutes: 150, splitAllowed: true, minBlockMinutes: 30 }]);
    expect((await f.run({ type: "propose_schedule", items: [], preferredStartTime: "14:30" })).ok).toBe(true);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan.settings.workStart).toBe("14:30");
    expect(plan.items[0].startTime).toBe("14:30");
    expect(f.writes).toBe(0);
  });

  it("源日期超过7天时不丢项或擅自扩大规划窗口", async () => {
    const f = fixture([{ seedId: "seed_first", title: "第一项", targetDate: day, durationMinutes: 30 }, { seedId: "seed_second", title: "第二项", targetDate: "2026-11-10", durationMinutes: 30 }]);
    const result = await f.run();
    expect(result.ok).toBe(false);
    expect(result.reply).toContain("7天");
    expect(f.state.snapshot().pending_plan).toBeUndefined();
    expect(f.reads).toBe(0);
    expect(f.writes).toBe(0);
  });
});
