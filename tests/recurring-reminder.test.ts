// 重复提醒回归：使用内存或独立临时队列，外发完全替身，不读写真实业务状态。
import { describe, it, expect, vi } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryWechatReminderStore, createFileWechatReminderStore, buildWechatReminderJobs, dispatchDueWechatReminders, inspectWechatReminderStatus, type RecurringReminderSeries } from "../src/wechat-reminder/index.js";

const now = "2026-10-30T00:00:00Z";

// 固定上海08:00登记，首个09:00实例尚未到提前45分钟的提醒时刻。
function series(id = "uid_0", extra: Partial<RecurringReminderSeries> = {}): RecurringReminderSeries {
  return { eventId: id, event: { title: "重复会议", date: "2026-10-30", startTime: "09:00", endTime: "10:00", recurrence: { frequency: "daily", count: 3 } }, leadMinutes: [45], registeredAt: now, ...extra };
}

// 每个文件用例都有独立目录，便于重建store验证磁盘兼容，不接触用户队列。
async function fileFixture() {
  const directory = await mkdtemp(join(tmpdir(), "navi-recurring-reminder-"));
  return join(directory, "jobs.json");
}

// 实例编号使用飞书原始开始秒，改期后的新时间不能改变这条排除记录。
function instanceId(day: string) {
  return `uid_${Date.parse(`${day}T09:00:00+08:00`) / 1000}`;
}

describe("模板与未来实例", () => {
  it("COUNT实例使用稳定jobId，多次刷新不重复", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    const first = await store.list();
    expect(first).toHaveLength(3);
    expect(first.every(job => job.recurringSeriesId === "uid_0")).toBe(true);
    await store.materializeRecurringSeries!(now);
    expect((await store.list()).map(job => job.jobId)).toEqual(first.map(job => job.jobId));
  });

  it("无限序列滚动未来60天，不遍历或补发过去实例", async () => {
    const store = createMemoryWechatReminderStore();
    const input = series();
    input.event.recurrence = { frequency: "daily" };
    await store.upsertRecurringSeries!(input, now);
    const first = await store.list();
    expect(first).toHaveLength(60);
    const later = "2026-11-09T00:00:00Z";
    await store.materializeRecurringSeries!(later);
    const rolled = await store.list();
    expect(rolled.length).toBeGreaterThan(first.length);
    expect(rolled.filter(job => job.occurrenceExpired).length).toBeGreaterThan(0);
    await store.materializeRecurringSeries!(later);
    expect((await store.list()).map(job => job.jobId)).toEqual(rolled.map(job => job.jobId));
  });

  it("有限次数耗尽后没有未来任务，但仍可查询模板", async () => {
    const input = series();
    input.event.date = "2020-01-01";
    input.event.recurrence = { frequency: "daily", count: 2 };
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(input, now);
    expect(await store.list()).toEqual([]);
    expect(await store.listRecurringSeries!()).toHaveLength(1);
  });

  it("未来实例的due已过时也不补生成待发任务", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), "2026-10-30T00:30:00Z");
    expect((await store.list()).map(job => job.start)).toEqual(["2026-10-31 09:00", "2026-11-01 09:00"]);
  });

  it("支持显式多个提前量、秒精度到点和关闭提醒", async () => {
    const store = createMemoryWechatReminderStore();
    const input = series("multiple_0", { leadMinutes: [30, 60], leadSource: "explicit" });
    input.event.startTime = "10:00";
    input.event.endTime = "11:00";
    await store.upsertRecurringSeries!(input, now);
    expect(await store.list()).toHaveLength(6);
    const atStart = series("at-start_0", { leadMinutes: [0], leadSource: "at_start" });
    atStart.event.startTime = "09:00:30";
    await store.upsertRecurringSeries!(atStart, now);
    expect((await store.list()).filter(job => job.recurringSeriesId === "at-start_0")).toMatchObject([{ leadMinutes: 0, leadSource: "at_start", dueAt: "2026-10-30T01:00:30.000Z" }, {}, {}]);
    await store.upsertRecurringSeries!({ ...input, leadMinutes: [] }, now);
    expect((await store.list()).some(job => job.recurringSeriesId === "multiple_0")).toBe(false);
  });

  it("upsert只替换同系列未发送任务，保留sent、未知和普通任务", async () => {
    const ordinary = buildWechatReminderJobs({ id: "ordinary", title: "普通事项", start: "2026-10-30 15:00" }, [45])[0];
    const store = createMemoryWechatReminderStore([ordinary]);
    await store.upsertRecurringSeries!(series(), now);
    const jobs = (await store.list()).filter(job => job.recurringSeriesId);
    await store.markSent(jobs[0].jobId);
    await store.markFailed(jobs[1].jobId, "发送结果未知", now, true);
    const updated = series();
    updated.event.title = "改名后的会议";
    await store.upsertRecurringSeries!(updated, now);
    const saved = await store.list();
    expect(saved.find(job => job.jobId === jobs[0].jobId)?.status).toBe("sent");
    expect(saved.find(job => job.jobId === jobs[1].jobId)?.deliveryUncertain).toBe(true);
    expect(saved.find(job => job.jobId === jobs[2].jobId)?.title).toBe("改名后的会议");
    expect(saved.find(job => job.jobId === ordinary.jobId)).toEqual(ordinary);
  });
});

describe("过期和发送保护", () => {
  it("发送锁内刷新系列，再发送五分钟缓冲内的到期任务", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    const deliver = vi.fn(async () => ({ ok: true as const, mode: "wechat", message: "替身成功" }));
    expect(await dispatchDueWechatReminders({ store, now: "2026-10-30T00:19:00Z", delivery: { deliver } })).toEqual({ ok: true, sent: 1, failed: 0 });
    await dispatchDueWechatReminders({ store, now: "2026-10-30T00:19:00Z", delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("系列due过期标为可见failed并暂停重试，不修改sent或普通提醒", async () => {
    const ordinary = buildWechatReminderJobs({ id: "ordinary", title: "普通事项", start: "2026-10-30 09:00" }, [45])[0];
    const store = createMemoryWechatReminderStore([ordinary]);
    await store.upsertRecurringSeries!(series(), now);
    const deliver = vi.fn(async () => ({ ok: true as const, mode: "wechat", message: "替身成功" }));
    await dispatchDueWechatReminders({ store, now: "2026-10-30T00:21:00Z", delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
    const expired = (await store.list()).find(job => job.recurringSeriesId);
    expect(expired).toMatchObject({ status: "failed", occurrenceExpired: true, lastError: "本次提醒时刻已过，未补发" });
    const status = await inspectWechatReminderStatus({ store, now: "2026-10-30T00:21:00Z" });
    expect(status.failedJobs.some(job => job.lastError === "本次提醒时刻已过，未补发")).toBe(true);
    expect((await store.list()).find(job => job.eventId === "ordinary")?.status).toBe("sent");
  });

  it("未知发送结果跨刷新与upsert持续保留，不被过期或新任务复活", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    const deliver = vi.fn(async () => ({ ok: false as const, mode: "wechat", message: "未知", deliveryUncertain: true }));
    await dispatchDueWechatReminders({ store, now: "2026-10-30T00:15:00Z", delivery: { deliver } });
    await store.materializeRecurringSeries!("2026-10-30T00:30:00Z");
    await store.upsertRecurringSeries!(series(), "2026-10-30T00:30:00Z");
    await dispatchDueWechatReminders({ store, now: "2026-10-30T00:30:00Z", delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await store.list()).some(job => job.deliveryUncertain)).toBe(true);
  });
});

describe("取消、文件和并发", () => {
  it("取消原实例秒后刷新不复活，改期后的普通新时刻任务保留", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    const id = instanceId("2026-10-31");
    await store.cancelForEvents([id]);
    const changed = buildWechatReminderJobs({ id, title: "改期会议", start: "2026-10-31 11:00" }, [45])[0];
    await store.addMany([changed]);
    await store.materializeRecurringSeries!(now);
    expect((await store.list()).some(job => job.start === "2026-10-31 09:00")).toBe(false);
    expect((await store.list()).find(job => job.jobId === changed.jobId)).toEqual(changed);
    expect((await store.listRecurringSeries!())[0].excludedOccurrences).toEqual([String(Date.parse("2026-10-31T09:00:00+08:00") / 1000)]);
    await store.upsertRecurringSeries!(series(), now);
    expect((await store.list()).some(job => job.start === "2026-10-31 09:00")).toBe(false);
  });

  it("取消整个系列移除模板，保留已发送和未知事实", async () => {
    const store = createMemoryWechatReminderStore();
    await store.upsertRecurringSeries!(series(), now);
    const jobs = await store.list();
    await store.markSent(jobs[0].jobId);
    await store.markFailed(jobs[1].jobId, "未知", now, true);
    await store.cancelForEvents(["uid_0"]);
    await store.materializeRecurringSeries!(now);
    expect(await store.listRecurringSeries!()).toEqual([]);
    expect(await store.list()).toMatchObject([{ status: "sent" }, { deliveryUncertain: true }]);
  });

  it("旧jobs文件兼容，重载恢复模板与排除记录，普通写入不覆盖模板", async () => {
    const path = await fileFixture();
    await writeFile(path, JSON.stringify({ jobs: [] }), "utf8");
    const first = createFileWechatReminderStore(path);
    await first.upsertRecurringSeries!(series(), now);
    await first.cancelForEvents([instanceId("2026-10-31")]);
    const second = createFileWechatReminderStore(path);
    await second.addMany(buildWechatReminderJobs({ id: "ordinary", title: "普通事项", start: "2026-10-30 15:00" }, [45]));
    await second.materializeRecurringSeries!(now);
    expect(await second.listRecurringSeries!()).toHaveLength(1);
    expect((await second.list()).some(job => job.start === "2026-10-31 09:00")).toBe(false);
    expect((await second.list()).some(job => job.eventId === "ordinary")).toBe(true);
    const raw = JSON.parse(await readFile(path, "utf8"));
    expect(raw.recurringSeries[0].excludedOccurrences).toHaveLength(1);
  });

  it("独立文件store并发新增、普通写入和取消刷新不会丢记录或复活", async () => {
    const path = await fileFixture(), a = createFileWechatReminderStore(path), b = createFileWechatReminderStore(path);
    const other = series("other_0");
    other.event.title = "另一个系列";
    await Promise.all([a.upsertRecurringSeries!(series(), now), b.upsertRecurringSeries!(other, now), a.addMany(buildWechatReminderJobs({ id: "ordinary", title: "普通事项", start: "2026-10-30 15:00" }, [45]))]);
    expect(await b.listRecurringSeries!()).toHaveLength(2);
    expect((await b.list()).some(job => job.eventId === "ordinary")).toBe(true);
    await Promise.all([a.cancelForEvents(["uid_0"]), b.materializeRecurringSeries!(now)]);
    expect((await b.listRecurringSeries!()).map(item => item.eventId)).toEqual(["other_0"]);
    expect((await b.list()).some(job => job.recurringSeriesId === "uid_0")).toBe(false);
  });

  it("坏新字段明确报错，不能在普通写入时覆盖成空模板", async () => {
    const path = await fileFixture();
    for (const recurringSeries of [null, {}, [{ eventId: "broken" }]]) {
      const original = JSON.stringify({ jobs: [], recurringSeries });
      await writeFile(path, original, "utf8");
      const store = createFileWechatReminderStore(path);
      await expect(store.list()).rejects.toThrow();
      await expect(store.addMany([])).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(original);
    }
  });

  it("模板上限100明确拒绝第101个，并保持现有模板", async () => {
    const templates = Array.from({ length: 100 }, (_, index) => series(`series-${index}_0`));
    const store = createMemoryWechatReminderStore([], templates);
    await expect(store.upsertRecurringSeries!(series("extra_0"), now)).rejects.toThrow(/上限/);
    expect(await store.listRecurringSeries!()).toHaveLength(100);
  });
});

// 发送与取消并行时，后续任务必须按最新队列判断，已发送事实不能被过期刷新改写。
describe("刷新与发送的交错", () => {
  it("发送第一项期间取消第二系列，不会在本轮或下轮复活第二项", async () => {
    const store = createMemoryWechatReminderStore();
    const a = series("first_0"), b = series("second_0");
    a.event.recurrence = { frequency: "daily", count: 1 };
    b.event.recurrence = { frequency: "daily", count: 1 };
    b.event.title = "第二项";
    await store.upsertRecurringSeries!(a, now);
    await store.upsertRecurringSeries!(b, now);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const deliver = vi.fn(async () => { started(); await gate; return { ok: true as const, mode: "wechat", message: "替身成功" }; });
    const running = dispatchDueWechatReminders({ store, now: "2026-10-30T00:15:00Z", delivery: { deliver } });
    await entered;
    await store.cancelForEvents(["second_0"]);
    release();
    await running;
    await dispatchDueWechatReminders({ store, now: "2026-10-30T00:16:00Z", delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
    const sent = (await store.list()).find(job => job.status === "sent")!;
    await store.materializeRecurringSeries!("2026-11-05T00:00:00Z");
    expect((await store.list()).find(job => job.jobId === sent.jobId)).toEqual(sent);
    expect((await store.listRecurringSeries!()).some(item => item.eventId === "second_0")).toBe(false);
  });

  it("没有重复模板时保留普通提醒对既有时间字符串的兼容", async () => {
    const store = createMemoryWechatReminderStore(buildWechatReminderJobs({ id: "ordinary", title: "普通事项", start: "2026-10-30 09:00" }, [45]));
    const deliver = vi.fn(async () => ({ ok: true as const, mode: "wechat", message: "替身成功" }));
    const result = await dispatchDueWechatReminders({ store, now: "2026-10-30T00:15:00", delivery: { deliver } });
    expect(result.ok).toBe(true);
  });
});

// 同一时刻的分钟/秒格式不能让发送事实变成另一个待发任务。
it("零秒格式变更不改变jobId，也不会让已发送或未知实例再次出现", async () => {
  const store = createMemoryWechatReminderStore();
  await store.upsertRecurringSeries!(series(), now);
  const first = await store.list();
  await store.markSent(first[0].jobId);
  await store.markFailed(first[1].jobId, "未知", now, true);
  const formatted = series();
  formatted.event.startTime = "09:00:00";
  formatted.event.endTime = "10:00:00";
  await store.upsertRecurringSeries!(formatted, now);
  expect((await store.list()).map(job => job.jobId)).toEqual(first.map(job => job.jobId));
  expect((await store.list())[0].status).toBe("sent");
  expect((await store.list())[1].deliveryUncertain).toBe(true);
});

it("未来60天使用排他结束边界，到点登记不会额外生成第61天", async () => {
  const at = "2026-10-30T01:00:00Z";
  const input = series("boundary_0", { leadMinutes: [0], leadSource: "at_start", registeredAt: at });
  input.event.recurrence = { frequency: "daily" };
  const store = createMemoryWechatReminderStore();
  await store.upsertRecurringSeries!(input, at);
  expect(await store.list()).toHaveLength(60);
  expect((await store.list())[0].dueAt).toBe(at.replace("Z", ".000Z"));
});
