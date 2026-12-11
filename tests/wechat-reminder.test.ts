// P9 微信提醒任务测试：只验证本地提醒队列、CLI 和发送闸门，不扫飞书日历。

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createInjectedProactiveDelivery } from "../src/live/proactive-delivery.js";
import {
  DEFAULT_WECHAT_REMINDER_LEAD_MINUTES,
  buildWechatReminderJobs,
  createMemoryWechatReminderStore,
  dispatchDueWechatReminders,
  formatWechatReminderMessage,
  inspectWechatReminderStatus,
} from "../src/wechat-reminder/index.js";

describe("WeChat reminder queue", () => {
  it("只给出还剩多久、钟点、会议名和有用的地点或会议号", () => {
    const date = "2026-05-09 14:00";
    const [early] = buildWechatReminderJobs({ id:"room", title:"某某会议", start:date, location:"排练室" }, [15]);
    const [live] = buildWechatReminderJobs({ id:"online", title:"某某会议", start:date, notes:"准备演练资料\n腾讯会议 会议号：123 456" }, [], { leadSource:"at_start" });
    expect(formatWechatReminderMessage(early, early.dueAt)).toBe("15 分钟后，14:00「某某会议」，在排练室");
    expect(formatWechatReminderMessage(live, live.dueAt)).toBe("「某某会议」要开始了，腾讯会议 123 456");
  });
  it("uses one 45-minute default reminder to avoid repeated reminders", () => {
    expect(DEFAULT_WECHAT_REMINDER_LEAD_MINUTES).toEqual([45]);
    expect(buildWechatReminderJobs({ id: "evt_default", title: "投委会", start: "2026-05-09 15:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES)).toEqual([
      {
        jobId: "wechat-reminder:evt_default:2026-05-09 15:00:45",
        eventId: "evt_default",
        title: "投委会",
        start: "2026-05-09 15:00",
        leadMinutes: 45,
        dueAt: "2026-05-09T06:15:00.000Z",
        status: "pending",
      },
    ]);
  });

  it("uses explicit reminder leads while keeping 45 minutes as the default", () => {
    expect(
      buildWechatReminderJobs(
        { id: "evt_1", title: "投委会", start: "2026-05-09 15:00" },
        [120, 45],
        { leadSource: "explicit" },
      ),
    ).toEqual([
      {
        jobId: "wechat-reminder:evt_1:2026-05-09 15:00:120",
        eventId: "evt_1",
        title: "投委会",
        start: "2026-05-09 15:00",
        leadMinutes: 120,
        leadSource: "explicit",
        dueAt: "2026-05-09T05:00:00.000Z",
        status: "pending",
      },
      {
        jobId: "wechat-reminder:evt_1:2026-05-09 15:00:45",
        eventId: "evt_1",
        title: "投委会",
        start: "2026-05-09 15:00",
        leadMinutes: 45,
        leadSource: "explicit",
        dueAt: "2026-05-09T06:15:00.000Z",
        status: "pending",
      },
    ]);
  });

  it("skips reminder jobs when the user explicitly asks for no reminder", () => {
    expect(buildWechatReminderJobs({ id: "evt_no", title: "不用提醒", start: "2026-05-09 15:00" }, [0])).toEqual([]);
  });

  it("can create an at-time reminder job without changing the no-reminder meaning of zero", () => {
    expect(
      buildWechatReminderJobs(
        { id: "evt_at_start", title: "1011 的 TS", start: "2026-05-09 08:00" },
        DEFAULT_WECHAT_REMINDER_LEAD_MINUTES,
        { leadSource: "at_start" },
      ),
    ).toEqual([
      {
        jobId: "wechat-reminder:evt_at_start:2026-05-09 08:00:0",
        eventId: "evt_at_start",
        title: "1011 的 TS",
        start: "2026-05-09 08:00",
        leadMinutes: 0,
        leadSource: "at_start",
        dueAt: "2026-05-09T00:00:00.000Z",
        status: "pending",
      },
    ]);
  });

  it("migrates old 40-minute default jobs to the current 45-minute default", async () => {
    const store = createMemoryWechatReminderStore([
      {
        jobId: "wechat-reminder:old_evt:2026-05-09 15:00:40",
        eventId: "old_evt",
        title: "旧默认提醒",
        start: "2026-05-09 15:00",
        leadMinutes: 40,
        dueAt: "2026-05-09T06:20:00.000Z",
        status: "pending",
      },
    ]);

    await expect(store.list()).resolves.toMatchObject([
      {
        jobId: "wechat-reminder:old_evt:2026-05-09 15:00:45",
        eventId: "old_evt",
        title: "旧默认提醒",
        start: "2026-05-09 15:00",
        leadMinutes: 45,
        dueAt: "2026-05-09T06:15:00.000Z",
        status: "pending",
      },
    ]);
  });

  it("drops old non-default queued jobs that were created before explicit reminder support", async () => {
    const store = createMemoryWechatReminderStore([
      {
        jobId: "wechat-reminder:old_evt:2026-05-09 15:00:30",
        eventId: "old_evt",
        title: "旧提醒",
        start: "2026-05-09 15:00",
        leadMinutes: 30,
        dueAt: "2026-05-09T06:30:00.000Z",
        status: "pending",
      },
    ]);

    await expect(store.list()).resolves.toEqual([]);
  });

  it("dispatches only due unsent jobs and marks them sent after WeChat delivery succeeds", async () => {
    const store = createMemoryWechatReminderStore([
      ...buildWechatReminderJobs({ id: "evt_1", title: "投委会", start: "2026-05-09 15:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
      ...buildWechatReminderJobs({ id: "evt_2", title: "客户电话", start: "2026-05-09 16:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
    ]);
    const delivered: string[] = [];
    const delivery = createInjectedProactiveDelivery(async (input) => {
      delivered.push(input.message);
      return { ok: true, mode: "wechat", message: "sent" };
    });

    const result = await dispatchDueWechatReminders({
      store,
      delivery,
      now: "2026-05-09T06:35:00.000Z",
    });

    expect(result).toEqual({ ok: true, sent: 1, failed: 0 });
    expect(delivered).toEqual(["25 分钟后，15:00「投委会」"]);
    await expect(store.list()).resolves.toMatchObject([
      { jobId: "wechat-reminder:evt_1:2026-05-09 15:00:45", status: "sent" },
      { jobId: "wechat-reminder:evt_2:2026-05-09 16:00:45", status: "pending" },
    ]);
  });

  it("uses actual remaining minutes when a due reminder is dispatched late", async () => {
    const store = createMemoryWechatReminderStore([
      ...buildWechatReminderJobs({ id: "evt_late", title: "松帆交流", start: "2026-05-26 09:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
    ]);
    const delivered: string[] = [];
    const delivery = createInjectedProactiveDelivery(async (input) => {
      delivered.push(input.message);
      return { ok: true, mode: "wechat", message: "sent" };
    });

    const result = await dispatchDueWechatReminders({
      store,
      delivery,
      now: "2026-05-26T00:26:00.000Z",
    });

    expect(result).toEqual({ ok: true, sent: 1, failed: 0 });
    expect(delivered).toEqual(["34 分钟后，09:00「松帆交流」"]);
  });

  it("keeps failed due jobs visible and unsent after WeChat delivery fails", async () => {
    const store = createMemoryWechatReminderStore([
      ...buildWechatReminderJobs({ id: "evt_failed", title: "投委会", start: "2026-05-09 15:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
    ]);
    const delivery = createInjectedProactiveDelivery(async () => ({
      ok: false,
      mode: "wechat",
      message: "network unavailable",
    }));

    const result = await dispatchDueWechatReminders({
      store,
      delivery,
      now: "2026-05-09T06:35:00.000Z",
    });

    expect(result).toEqual({ ok: false, sent: 0, failed: 1 });
    await expect(store.list()).resolves.toMatchObject([
      {
        jobId: "wechat-reminder:evt_failed:2026-05-09 15:00:45",
        status: "failed",
        lastError: "network unavailable",
        lastAttemptAt: "2026-05-09T06:35:00.000Z",
      },
    ]);
  });

  it("cancels unsent reminder jobs when their calendar event is deleted", async () => {
    const sentJob = {
      ...buildWechatReminderJobs({ id: "evt_delete", title: "已发提醒", start: "2026-05-09 13:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES)[0],
      status: "sent" as const,
    };
    const failedJob = {
      ...buildWechatReminderJobs({ id: "evt_delete", title: "失败提醒", start: "2026-05-09 14:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES)[0],
      status: "failed" as const,
      lastError: "wechat failed",
      lastAttemptAt: "2026-05-09T05:20:00.000Z",
    };
    const store = createMemoryWechatReminderStore([
      sentJob,
      failedJob,
      ...buildWechatReminderJobs({ id: "evt_delete", title: "待删提醒", start: "2026-05-09 15:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
      ...buildWechatReminderJobs({ id: "evt_keep", title: "保留提醒", start: "2026-05-09 16:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
    ]);

    await store.cancelForEvents(["evt_delete"]);

    await expect(store.list()).resolves.toMatchObject([
      { eventId: "evt_delete", title: "已发提醒", status: "sent" },
      { eventId: "evt_keep", title: "保留提醒", status: "pending" },
    ]);
  });

  it("deduplicates active reminder jobs that would send the same WeChat message", async () => {
    const store = createMemoryWechatReminderStore([
      ...buildWechatReminderJobs({ id: "evt_old", title: "取快递", start: "2026-05-17 14:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
      ...buildWechatReminderJobs({ id: "evt_new", title: "取快递", start: "2026-05-17 14:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
    ]);
    const delivered: string[] = [];
    const delivery = createInjectedProactiveDelivery(async (input) => {
      delivered.push(input.message);
      return { ok: true, mode: "wechat", message: "sent" };
    });

    const result = await dispatchDueWechatReminders({
      store,
      delivery,
      now: "2026-05-17T05:30:00.000Z",
    });

    expect(result).toEqual({ ok: true, sent: 1, failed: 0 });
    expect(delivered).toEqual(["30 分钟后，14:00「取快递」"]);
    await expect(store.list()).resolves.toMatchObject([{ eventId: "evt_new", status: "sent" }]);
  });

  it("summarizes queue status without reading Feishu calendar", async () => {
    const store = createMemoryWechatReminderStore([
      { ...buildWechatReminderJobs({ id: "evt_due", title: "投委会", start: "2026-05-09 15:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES)[0] },
      { ...buildWechatReminderJobs({ id: "evt_later", title: "客户电话", start: "2026-05-09 16:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES)[0] },
      { ...buildWechatReminderJobs({ id: "evt_sent", title: "已提醒", start: "2026-05-09 17:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES)[0], status: "sent" },
      {
        ...buildWechatReminderJobs({ id: "evt_failed", title: "失败提醒", start: "2026-05-09 18:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES)[0],
        status: "failed",
        lastError: "wechat failed",
        lastAttemptAt: "2026-05-09T09:20:00.000Z",
      },
    ]);

    await expect(inspectWechatReminderStatus({ store, now: "2026-05-09T06:35:00.000Z" })).resolves.toEqual({
      ok: true,
      total: 4,
      pending: 2,
      due: 1,
      sent: 1,
      failed: 1,
      nextDueAt: "2026-05-09T06:15:00.000Z",
      failedJobs: [
        {
          jobId: "wechat-reminder:evt_failed:2026-05-09 18:00:45",
          title: "失败提醒",
          dueAt: "2026-05-09T09:15:00.000Z",
          lastError: "wechat failed",
          lastAttemptAt: "2026-05-09T09:20:00.000Z",
        },
      ],
    });
  });

  it("runs the dispatcher CLI in dry-run mode without reading Feishu calendar", () => {
    const root = join(tmpdir(), `wechat-reminder-${Date.now()}`);
    const stateFile = join(root, "state", "wechat-reminders.json");
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(
      stateFile,
      JSON.stringify(
        {
          jobs: buildWechatReminderJobs({ id: "evt_cli", title: "投委会", start: "2026-05-09 15:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = spawnSync("npm", ["run", "live:wechat-reminder-dispatcher"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        WECHAT_REMINDER_STATE_FILE: stateFile,
        WECHAT_REMINDER_NOW: "2026-05-09T06:35:00.000Z",
      },
      encoding: "utf8",
    });

    rmSync(root, { recursive: true, force: true });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WeChat reminder dispatcher: ok");
    expect(result.stdout).toContain("sent=0");
    expect(result.stdout).toContain("mode=dry-run");
    expect(result.stdout).toContain("pending=1");
    expect(result.stdout).toContain("storedFailed=0");
    expect(result.stdout + result.stderr).not.toContain("FEISHU");
  });

  it("prints queue status without requiring WeChat delivery env", () => {
    const root = join(tmpdir(), `wechat-reminder-status-${Date.now()}`);
    const stateFile = join(root, "state", "wechat-reminders.json");
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(
      stateFile,
      JSON.stringify(
        {
          jobs: buildWechatReminderJobs({ id: "evt_status", title: "状态检查", start: "2026-05-09 15:00" }, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES),
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = spawnSync("npm", ["run", "live:wechat-reminder-dispatcher"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        WECHAT_REMINDER_MODE: "status",
        WECHAT_REMINDER_STATE_FILE: stateFile,
        WECHAT_REMINDER_NOW: "2026-05-09T06:35:00.000Z",
        PROACTIVE_DELIVERY_MODE: "wechat",
      },
      encoding: "utf8",
    });

    rmSync(root, { recursive: true, force: true });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WeChat reminder status: ok");
    expect(result.stdout).toContain("mode=status");
    expect(result.stdout).toContain("pending=1");
    expect(result.stdout).toContain("due=1");
    expect(result.stdout + result.stderr).not.toContain("FEISHU");
    expect(result.stdout + result.stderr).not.toContain("缺少 LIVE_PROACTIVE_ENABLE_WECHAT_SEND");
  });
});
