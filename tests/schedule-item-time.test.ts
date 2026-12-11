// 具体事项的结构化开始时间不成为全局习惯，使用内存来源验证精确分钟与显式覆盖。
import { describe, it, expect } from "vitest";
import { executeScheduleProposal } from "../src/agent-api/schedule-flow.js";
import { createMemoryMemoryDreamStore } from "../src/memory-dream/index.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { seedScheduleItem } from "../src/agent-api/todo-schedule-constraints.js";
import { proposeSchedule } from "../src/scheduler/index.js";
import type { SeedLiteItem } from "../src/seed-lite/index.js";

const day = "2026-11-02", now = "2026-10-31T08:00:00+08:00";

// 每个事项的时间只写入自己的schedule_candidate，故意给全局默认16点以检查优先级。
function fixture(items: Array<{ seed: SeedLiteItem; time?: string }>) {
  const state = createShortTermStateStore({ seed_items: items.map(item => item.seed) });
  const memoryDreamStore = createMemoryMemoryDreamStore({ entries: items.map(({ seed, time }, index) => ({ id: "memory_" + index, kind: "schedule_candidate", summary: "排程候选：" + seed.title, sourceIds: [seed.seedId], confidence: .95 - index * .05, status: "stable", reinforcementCount: 1, firstSeenAt: now, lastSeenAt: now, updatedAt: now, metadata: { targetDate: seed.targetDate || day, ...(time ? { preferredStartTime: time } : {}), durationMinutes: seed.durationMinutes || 30 } })) });
  let writes = 0;
  return { state, get writes() { return writes; }, async run(extra: any = {}) {
    return executeScheduleProposal({ action: { type: "propose_schedule", items: [], ...extra }, state, memoryDreamStore, defaultDate: day, defaultStartTime: "16:00", now, timezone: "Asia/Shanghai", fallbackItems: items.map(item => seedScheduleItem(item.seed)), calendar: {
      listEvents: async () => ({ ok: true, data: [] }), createEvent: async () => { writes++; throw Error("禁止写入"); }, updateEvent: async () => { writes++; throw Error("禁止修改"); }, deleteEvent: async () => { writes++; throw Error("禁止删除"); },
    } });
  } };
}

describe("任务自身的时间提示", () => {
  it.each(["14:00", "15:15"])("%s自身时间优先于全局默认16点", async time => {
    const f = fixture([{ seed: { seedId: "seed_task", title: "具体事项", durationMinutes: 30 }, time }]);
    expect((await f.run()).ok).toBe(true);
    expect(f.state.snapshot().pending_schedule?.options[0].items[0].startTime).toBe(time);
    expect(f.writes).toBe(0);
  });

  it("不同任务分别保留9点与15:15，不互相变成全局偏好", async () => {
    const f = fixture([{ seed: { seedId: "seed_first", title: "先做事项", durationMinutes: 30 }, time: "09:00" }, { seed: { seedId: "seed_second", title: "后做事项", durationMinutes: 30 }, time: "15:15" }]);
    expect((await f.run()).ok).toBe(true);
    expect(f.state.snapshot().pending_schedule?.options[0].items.map(item => item.startTime)).toEqual(["09:00", "15:15"]);
    expect(f.writes).toBe(0);
  });

  it("用户本轮明确10:30覆盖事项旧14点提示", async () => {
    const f = fixture([{ seed: { seedId: "seed_task", title: "具体事项", durationMinutes: 30 }, time: "14:00" }]);
    expect((await f.run({ preferredStartTime: "10:30" })).ok).toBe(true);
    expect(f.state.snapshot().pending_schedule?.options[0].items[0].startTime).toBe("10:30");
    expect(f.writes).toBe(0);
  });

  it("用户明确改为上午时不会继续套用事项旧15:15", async () => {
    const f = fixture([{ seed: { seedId: "seed_task", title: "具体事项", durationMinutes: 30 }, time: "15:15" }]);
    expect((await f.run({ preferredWindow: "morning" })).ok).toBe(true);
    expect(f.state.snapshot().pending_schedule?.options[0].items[0].startTime).toBe("09:00");
    expect(f.writes).toBe(0);
  });

  it("转规划预览后15:15只限制自身，其他事项仍可9点开始并跨状态恢复保留", async () => {
    const f = fixture([{ seed: { seedId: "seed_first", title: "短事项", durationMinutes: 10 } }, { seed: { seedId: "seed_second", title: "具体事项", durationMinutes: 30 }, time: "15:15" }]);
    expect((await f.run()).ok).toBe(true);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan.items.find(item => item.taskId === "seed_first")?.startTime).toBe("09:00");
    expect(plan.items.find(item => item.taskId === "seed_second")?.startTime).toBe("15:15");
    expect(plan.settings.workStart).toBeUndefined();
    expect((plan.tasks[1] as any).preferredStartTime).toBe("15:15");
    const restored = createShortTermStateStore(JSON.parse(JSON.stringify(f.state.snapshot())));
    expect((restored.snapshot().pending_plan?.tasks[1] as any).preferredStartTime).toBe("15:15");
    expect(f.writes).toBe(0);
  });

  it("规划预览也接受显式时间覆盖，并清除旧下午时段偏好", async () => {
    const f = fixture([{ seed: { seedId: "seed_task", title: "具体事项", durationMinutes: 60, splitAllowed: true, preferredWindow: "afternoon" }, time: "15:15" }]);
    expect((await f.run({ preferredStartTime: "09:15" })).ok).toBe(true);
    const plan = f.state.snapshot().pending_plan!;
    expect(plan.items[0].startTime).toBe("09:15");
    expect(plan.tasks[0]).not.toHaveProperty("preferredWindow");
    expect((plan.tasks[0] as any).preferredStartTime).toBe("09:15");
    expect(f.writes).toBe(0);
  });

  it("非半小时时刻结束后的下一项不向前取整或跳过15:45", async () => {
    const result = await proposeSchedule({ date: day, items: [{ title: "第一项", durationMinutes: 30, preferredStartTime: "15:15" }, { title: "第二项", durationMinutes: 30 }], optionCount: 1, calendar: { listEvents: async () => ({ ok: true, data: [] }) } as any });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pendingSchedule.options[0].items.map(item => item.startTime)).toEqual(["15:15", "15:45"]);
  });

  it.each([{ duration: 45, second: "10:00" }, { duration: 15, second: "09:30" }])("普通任务用时$duration分钟时继续使用原半小时候选网格", async ({ duration, second }) => {
    const result = await proposeSchedule({ date: day, items: [{ title: "第一项", durationMinutes: duration }, { title: "第二项", durationMinutes: duration }], optionCount: 1, calendar: { listEvents: async () => ({ ok: true, data: [] }) } as any });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.pendingSchedule.options[0].items.map(item => item.startTime)).toEqual(["09:00", second]);
  });
});

it.each([{old:'15:15',window:'morning',expected:'09:00'},{old:'10:30',window:'afternoon',expected:'14:00'},{old:'10:00',window:'later',expected:'15:00'}])('本轮$window取代继承的旧$old提示，确认只保留新时段',async({old,window,expected})=>{
 const f=fixture([{seed:{seedId:'seed_task',title:'旧钟点事项',durationMinutes:30},time:old}]);const result=await f.run({preferredWindow:window});expect(result.ok).toBe(true);expect(f.state.snapshot().pending_schedule?.options[0].items[0].startTime).toBe(expected);expect(f.writes).toBe(0);
});
it('续改粗时段可以替换旧开始提示，但不能顺带清除结束硬上限',async()=>{
 const state=createShortTermStateStore({pending_schedule:{date:day,options:[{optionNumber:1,items:[{itemNumber:1,title:'核对单据',date:day,startTime:'15:00',endTime:'15:30',durationMinutes:30,preferredStartTime:'15:00',preferredEndTime:'16:00'}]}]}});
 const result=await executeScheduleProposal({action:{type:'propose_schedule',contextRef:'pending_schedule',items:[],preferredWindow:'morning'},state,now,calendar:{listEvents:async()=>({ok:true,data:[]})} as any});expect(result.ok).toBe(true);expect(state.snapshot().pending_schedule?.options[0].items[0]).toMatchObject({startTime:'09:00',preferredEndTime:'16:00'});
});
it('本轮同一请求明确给出的逐项开始下界仍与上午限制共同生效',async()=>{
 const state=createShortTermStateStore();const result=await executeScheduleProposal({action:{type:'propose_schedule',date:day,preferredWindow:'morning',items:[{title:'有明确新下界的事项',durationMinutes:30,preferredStartTime:'11:00',preferredEndTime:'12:00'}]},state,now,calendar:{listEvents:async()=>({ok:true,data:[]})} as any});expect(result.ok).toBe(true);expect(state.snapshot().pending_schedule?.options[0].items[0]).toMatchObject({startTime:'11:00',endTime:'11:30',preferredStartTime:'11:00',preferredEndTime:'12:00'});
});
it('本轮逐项下界与粗时段冲突时不在转规划时悄悄丢掉逐项限制',async()=>{
 const state=createShortTermStateStore();const result=await executeScheduleProposal({action:{type:'propose_schedule',date:day,preferredWindow:'morning',items:[{title:'当前限制矛盾',durationMinutes:30,preferredStartTime:'15:15',preferredEndTime:'16:00'}]},state,now,calendar:{listEvents:async()=>({ok:true,data:[]})} as any});expect(result.ok).toBe(false);expect(state.snapshot().pending_schedule).toBeUndefined();expect(state.snapshot().pending_plan?.items).toHaveLength(0);expect(state.snapshot().pending_plan?.tasks[0]).toMatchObject({preferredStartTime:'15:15',preferredWindow:'morning',preferredEndTime:'16:00'});
});
