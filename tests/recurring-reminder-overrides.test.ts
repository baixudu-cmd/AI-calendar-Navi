// 单次重复提醒设置的续改回归；只使用合成日程和独立临时队列。
import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMemoryWechatReminderStore, createFileWechatReminderStore, type WechatReminderStore, type RecurringReminderSeries } from "../src/wechat-reminder/index.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { synchronizeCalendarWrite } from "../src/agent-api/post-write.js";
import type { EventDraft } from "../src/contract/index.js";

const now = "2026-10-30T00:00:00Z";
const instanceId = `uid_${Date.parse("2026-10-31T09:00:00+08:00") / 1000}`;
const data = { id: instanceId, title: "合成会议", start: "2026-10-31 09:00", end: "2026-10-31 10:00" };

// 模板的首日与实例编号固定，避免读取当前日期或真实状态。
function series(atStart = false): RecurringReminderSeries {
  return { eventId: "uid_0", event: { title: "合成会议", date: "2026-10-30", startTime: "09:00", endTime: "10:00", recurrence: { frequency: "daily", count: 4 } }, leadMinutes: atStart ? [0] : [45], ...(atStart ? { leadSource: "at_start" as const } : {}), registeredAt: now };
}

// 同步真实业务函数的写后结果，不执行日历写入。
async function update(store: WechatReminderStore, patch: Partial<EventDraft>, changed = data) {
  return synchronizeCalendarWrite({ action: { type: "update_event", target: { kind: "last_event", eventId: changed.id }, patch }, data: changed, state: createShortTermStateStore(), wechatReminderStore: store, defaultLeads: [45], now });
}

// 只读取指定实例尚待发送的提前量。
async function leads(store: WechatReminderStore) {
  return (await store.list()).filter(job => job.eventId === instanceId && job.status === "pending").map(job => job.leadMinutes).sort((a, b) => b - a);
}

describe("实例提醒覆盖", () => {
  it("关闭单次提醒后改标题与地点都不恢复提醒", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    expect(await update(store, { reminderMinutes: 0 })).toBe("");
    expect(await update(store, { title: "新标题" }, { ...data, title: "新标题" })).toBe("");
    expect(await update(store, { location: "合成地点" })).toBe("");
    expect(await leads(store)).toEqual([]);
    await store.materializeRecurringSeries!(now);
    expect((await store.list()).some(job => job.start === data.start)).toBe(false);
  });

  it("到点系列改单次多个提前量后续改保留显式设置", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(true), now);
    await update(store, { reminderMinutes: [60, 30] });
    await update(store, { title: "新标题" }, { ...data, title: "新标题" });
    expect(await leads(store)).toEqual([60, 30]);
  });

  it("普通系列改单次到点提醒后续改仍使用到点", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    await update(store, { reminderAtStart: true });
    await update(store, { location: "合成地点" });
    expect(await leads(store)).toEqual([0]);
    expect((await store.list()).find(job => job.eventId === instanceId)?.leadSource).toBe("at_start");
  });

  it("关闭设置跨文件重开保留，之后可以明确改回提前提醒", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "navi-instance-override-")), "jobs.json");
    const first = createFileWechatReminderStore(path);
    await first.upsertRecurringSeries!(series(), now);
    await update(first, { reminderMinutes: 0 });
    const reopened = createFileWechatReminderStore(path);
    await update(reopened, { title: "重开后改名" }, { ...data, title: "重开后改名" });
    expect(await leads(reopened)).toEqual([]);
    await update(reopened, { reminderMinutes: 20 });
    await update(reopened, { location: "合成地点" });
    expect(await leads(reopened)).toEqual([20]);
  });

  it("旧队列没有覆盖字段时优先保留已有实例任务设置", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(true), now);
    await store.cancelForEvents([instanceId]);
    await store.addMany([{ jobId: "legacy-instance", eventId: instanceId, parentSeriesId: "uid_0", title: data.title, start: data.start, dueAt: "2026-10-31T00:30:00.000Z", leadMinutes: 30, leadSource: "explicit", status: "pending" }]);
    await update(store, { title: "新标题" }, { ...data, title: "新标题" });
    expect(await leads(store)).toEqual([30]);
  });

  it("关闭后再改标题保留未知回执，之后明确的新提醒时刻可以登记", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    const original = (await store.list()).find(job => job.start === data.start)!;
    await store.markFailed(original.jobId, "合成未知回执", now, true);
    await update(store, { reminderMinutes: 0 });
    await update(store, { title: "新标题" }, { ...data, title: "新标题" });
    expect(await leads(store)).toEqual([]);
    expect((await store.list()).find(job => job.jobId === original.jobId)?.deliveryUncertain).toBe(true);
    await update(store, { reminderMinutes: 10 });
    expect(await leads(store)).toEqual([10]);
    expect((await store.list()).find(job => job.jobId === original.jobId)?.deliveryUncertain).toBe(true);
  });

  it("母模板刷新保留实例覆盖和排除，整组取消仍清理改期任务", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    await update(store, { reminderMinutes: 0 });
    await store.upsertRecurringSeries!(series(), now);
    await update(store, { title: "新标题" }, { ...data, title: "新标题" });
    expect(await leads(store)).toEqual([]);
    await update(store, { reminderMinutes: 20, startTime: "11:00" }, { ...data, start: "2026-10-31 11:00", end: "2026-10-31 12:00" });
    await store.cancelForEvents(["uid_0"]);
    expect((await store.list()).some(job => job.status === "pending")).toBe(false);
  });

  it("独立文件store并发保存不同实例覆盖，重开后保留已发和未知事实", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "navi-instance-concurrent-")), "jobs.json");
    const first = createFileWechatReminderStore(path), second = createFileWechatReminderStore(path);
    await first.upsertRecurringSeries!(series(), now);
    const jobs = await first.list();
    const uncertain = jobs.find(job => job.start === data.start)!;
    const sent = jobs.find(job => job.start === "2026-11-01 09:00")!;
    await first.markFailed(uncertain.jobId, "合成未知回执", now, true);
    await first.markSent(sent.jobId);
    const other = { ...data, id: `uid_${Date.parse("2026-11-01T09:00:00+08:00") / 1000}`, start: "2026-11-01 09:00", end: "2026-11-01 10:00" };
    await Promise.all([update(first, { reminderMinutes: 0 }), update(second, { reminderAtStart: true }, other)]);
    const reopened = createFileWechatReminderStore(path);
    await update(reopened, { title: "重开后改名" }, { ...data, title: "重开后改名" });
    await update(reopened, { location: "合成地点" }, other);
    expect(await leads(reopened)).toEqual([]);
    const saved = await reopened.list();
    expect(saved.find(job => job.jobId === uncertain.jobId)?.deliveryUncertain).toBe(true);
    expect(saved.find(job => job.jobId === sent.jobId)?.status).toBe("sent");
    expect(saved.filter(job => job.eventId === other.id && job.status === "pending").map(job => job.leadMinutes)).toEqual([0]);
    expect((await reopened.listRecurringSeries!())[0].reminderOverrides).toHaveLength(2);
  });

  it.each([null, {}, [{ instanceId: "wrong_123", leadMinutes: [] }], [{ instanceId, leadMinutes: ["30"] }], [{ instanceId, leadMinutes: [0], leadSource: "invalid" }]])("覆盖字段损坏时拒绝读写并保留原文件 %#", async malformed => {
    const path = join(await mkdtemp(join(tmpdir(), "navi-instance-invalid-")), "jobs.json");
    const original = JSON.stringify({ jobs: [], recurringSeries: [{ ...series(), reminderOverrides: malformed }] });
    await writeFile(path, original, "utf8");
    const store = createFileWechatReminderStore(path);
    await expect(store.listRecurringSeries!()).rejects.toThrow();
    await expect(store.materializeRecurringSeries!(now)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(original);
  });
});
