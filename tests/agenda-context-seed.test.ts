// 待办约束回归：合成事项、独立临时文件与内存日历验证保存和规划，不调用外部服务。
import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMemorySeedLiteStore, createFileSeedLiteStore } from "../src/seed-lite/index.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { captureSeedLite, executeTodoInboxAction } from "../src/agent-api/todo-inbox.js";
import { proposeRangePlan } from "../src/agent-api/range-planning.js";

const constraints = { durationMinutes: 30, durationEstimated: false, priority: 1 as const, deadline: "2026-11-04", preferredWindow: "afternoon" as const, splitAllowed: true, minBlockMinutes: 15 };

describe("待办约束保存与继承", () => {
  it("改名、搁置和恢复保留限制，解除截止日不改指定日期", async () => {
    const store = createMemorySeedLiteStore();
    const first = await store.add({ title: "合成待办", targetDate: "2026-11-03", ...constraints });
    await store.update([first.seedId], { title: "改名", status: "shelved" });
    expect((await store.list())[0]).toMatchObject({ ...constraints, title: "改名", status: "shelved" });
    await store.update([first.seedId], { status: "active", deadline: null, preferredWindow: null });
    const restored = (await store.list())[0];
    expect(restored.targetDate).toBe("2026-11-03");
    expect(restored.durationMinutes).toBe(30);
    expect(restored).not.toHaveProperty("deadline");
    expect(restored).not.toHaveProperty("preferredWindow");
    expect(restored).not.toHaveProperty("status");
    const other = await store.add({ title: "另一个", ...constraints });
    await store.complete([first.seedId]);
    expect(await store.list()).toMatchObject([{ seedId: other.seedId, ...constraints }]);
  });

  it("旧JSON可以重开，新增限制和续改可以再次重开", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "navi-seed-agenda-")), "seeds.json");
    await writeFile(path, JSON.stringify({ seedItems: [{ seedId: "seed_old", title: "旧事项" }] }), "utf8");
    const store = createFileSeedLiteStore(path);
    expect(await store.list()).toEqual([{ seedId: "seed_old", title: "旧事项" }]);
    const created = await store.add({ title: "新事项", ...constraints });
    const reopened = createFileSeedLiteStore(path);
    await reopened.update([created.seedId], { title: "续改", durationMinutes: 45 });
    expect((await createFileSeedLiteStore(path).list())[1]).toMatchObject({ ...constraints, title: "续改", durationMinutes: 45 });
  });

  it("自然待办捕获向存储传递约束", async () => {
    const store = createMemorySeedLiteStore();
    await captureSeedLite({ title: "合成捕获", sourceText: "合成业务输入", createdAt: "2026-10-30T00:00:00Z", ...constraints, state: createShortTermStateStore(), seedStore: store });
    expect((await store.list())[0]).toMatchObject(constraints);
  });

  it("省略tasks时继承待办限制，不再把已知时长改成60分钟", async () => {
    const store = createMemorySeedLiteStore();
    const seed = await store.add({ title: "合成任务", targetDate: "2026-11-03", ...constraints });
    const state = createShortTermStateStore();
    const result = await proposeRangePlan({ action: { type: "plan_range", startDate: "2026-11-02", endDate: "2026-11-04" }, state, seedStore: store, now: "2026-10-30T00:00:00Z", calendar: { listEvents: async () => ({ ok: true, data: [] }) } as any });
    expect(result.ok).toBe(true);
    const plan = state.snapshot().pending_plan!;
    const { durationEstimated, ...knownConstraints } = constraints;
    expect(plan.tasks[0]).toMatchObject({ id: seed.seedId, ...knownConstraints, preferredDate: "2026-11-03" });
    expect(plan.tasks[0].durationEstimated).not.toBe(true);
    expect(plan.items[0]).toMatchObject({ date: "2026-11-03", startTime: "12:00", durationMinutes: 30 });
    expect(plan.assumptions.some(text => text.includes("60分钟"))).toBe(false);
  });

  it("旧待办缺时长时仍明确标注估算，不丢掉事项", async () => {
    const store = createMemorySeedLiteStore([{ seedId: "seed_old", title: "旧待办" }]);
    const state = createShortTermStateStore();
    const result = await proposeRangePlan({ action: { type: "plan_range", startDate: "2026-11-02", endDate: "2026-11-02" }, state, seedStore: store, now: "2026-10-30T00:00:00Z", calendar: { listEvents: async () => ({ ok: true, data: [] }) } as any });
    expect(result.ok).toBe(true);
    expect(state.snapshot().pending_plan?.tasks[0]).toMatchObject({ durationMinutes: 60, durationEstimated: true });
    expect(state.snapshot().pending_plan?.assumptions.join(" ")).toContain("估计");
  });

  it("无独立待办文件时续改解除限制，规划仍继承其余已知字段", async () => {
    const state = createShortTermStateStore();
    const seed = await captureSeedLite({ title: "状态待办", ...constraints, sourceText: "合成输入", createdAt: "2026-10-30T00:00:00Z", state, seedStore: undefined });
    const result = await executeTodoInboxAction({ type: "manage_todos", operation: "update", target: { seedId: seed.seedId }, patch: { title: "状态续改", deadline: null, preferredWindow: null } }, undefined, state);
    expect(result.ok).toBe(true);
    expect(state.snapshot().seed_items?.[0]).toMatchObject({ title: "状态续改", durationMinutes: 30, priority: 1, splitAllowed: true });
    expect(state.snapshot().seed_items?.[0]).not.toHaveProperty("deadline");
    expect(state.snapshot().seed_items?.[0]).not.toHaveProperty("preferredWindow");
    const planned = await proposeRangePlan({ action: { type: "plan_range", startDate: "2026-11-02", endDate: "2026-11-02" }, state, now: "2026-10-30T00:00:00Z", calendar: { listEvents: async () => ({ ok: true, data: [] }) } as any });
    expect(planned.ok).toBe(true);
    expect(state.snapshot().pending_plan?.tasks[0]).toMatchObject({ durationMinutes: 30, priority: 1, splitAllowed: true });
  });

  it.each([{ durationMinutes: 0 }, { priority: 4 }, { deadline: "2026-02-30" }, { preferredWindow: "night" }, { durationEstimated: "true" }, { splitAllowed: 1 }, { durationMinutes: 10, minBlockMinutes: 20 }])("非法约束拒绝新增与更新 %#", async invalid => {
    const store = createMemorySeedLiteStore();
    const original = await store.add({ title: "原始事项", ...constraints });
    await expect(store.add({ title: "非法事项", ...invalid } as any)).rejects.toThrow();
    await expect(store.update([original.seedId], invalid as any)).rejects.toThrow();
    expect(await store.list()).toEqual([original]);
  });

  it("磁盘约束损坏时拒绝后续写入，保留原文件", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "navi-seed-invalid-")), "seeds.json");
    const original = JSON.stringify({ seedItems: [{ seedId: "seed_bad", title: "损坏事项", durationMinutes: "30" }] });
    await writeFile(path, original, "utf8");
    const store = createFileSeedLiteStore(path);
    await expect(store.list()).rejects.toThrow();
    await expect(store.add({ title: "不能覆盖" })).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(original);
  });
});
