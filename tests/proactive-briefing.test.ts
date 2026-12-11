// P5 主动早晚报和提醒测试：只读日历事实，不触碰旧 private-toki 推送链路。

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DeterministicCalendarAdapter } from "../src/calendar-api/index.js";
import {
  createMemoryProactiveMessageStore,
  formatProactiveBriefingReport,
  runProactiveBriefing,
} from "../src/live/proactive-briefing.js";
import { createMemorySeedLiteStore } from "../src/seed-lite/index.js";

describe("proactive briefing and reminder", () => {
  it("builds a proactive morning briefing from calendar facts", async () => {
    const store = createMemoryProactiveMessageStore();
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([
        { id: "evt_1", title: "投委会", start: "2026-05-14 09:00" },
        { id: "evt_2", title: "客户电话", start: "2026-05-14 14:00" },
      ]),
      store,
      commit: true,
    });

    expect(result).toEqual({
      ok: true,
      mode: "morning",
      sent: true,
      key: "briefing:morning:2026-05-14",
      message: "早报｜2026年5月14日 星期四\n1. 2026年5月14日 星期四 09:00 投委会\n2. 2026年5月14日 星期四 14:00 客户电话",
    });
    await expect(store.hasSent("briefing:morning:2026-05-14")).resolves.toBe(true);
  });

  it("sorts proactive morning events by start time", async () => {
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([
        { id: "evt_2", title: "客户电话", start: "2026-05-14 14:00" },
        { id: "evt_1", title: "投委会", start: "2026-05-14 09:00" },
      ]),
      store: createMemoryProactiveMessageStore(),
    });

    if (!result.sent) throw new Error("expected morning briefing to be sent");
    expect(result.message).toBe("早报｜2026年5月14日 星期四\n1. 2026年5月14日 星期四 09:00 投委会\n2. 2026年5月14日 星期四 14:00 客户电话");
  });

  it("uses tomorrow for proactive evening briefing", async () => {
    const result = await runProactiveBriefing({
      mode: "evening",
      today: "2026-05-14",
      now: "2026-05-14T20:30:00+08:00",
      calendar: createCalendar([{ id: "evt_3", title: "晨会", start: "2026-05-15 09:30" }]),
      store: createMemoryProactiveMessageStore(),
    });

    if (!result.sent) throw new Error("expected evening briefing to be sent");
    expect(result.key).toBe("briefing:evening:2026-05-15");
    expect(result.message).toBe("晚报｜2026年5月15日 星期五\n1. 2026年5月15日 星期五 09:30 晨会");
  });

  it("adds Seed Lite items to proactive daily briefings", async () => {
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([{ id: "evt_1", title: "投委会", start: "2026-05-14 09:00" }]),
      store: createMemoryProactiveMessageStore(),
      seedStore: createMemorySeedLiteStore([{ seedId: "seed_1", title: "整理路演材料" }]),
    });

    if (!result.sent) throw new Error("expected briefing to be sent");
    expect(result.message).toContain("早报｜2026年5月14日 星期四");
    expect(result.message).toContain("1. 2026年5月14日 星期四 09:00 投委会");
    expect(result.message).toContain("待处理工作台：");
    expect(result.message).toContain("目前还有这些待处理事项");
    expect(result.message).toContain("待推进：");
    expect(result.message).toContain("整理路演材料");
    expect(result.message).not.toContain("第几个完成了");
  });

  it("gently pulls back overdue watchlist items in proactive daily briefings", async () => {
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([]),
      store: createMemoryProactiveMessageStore(),
      seedStore: createMemorySeedLiteStore([
        { seedId: "seed_1", title: "整理材料", targetDate: "2026-05-13" },
      ]),
    });

    if (!result.sent) throw new Error("expected briefing to be sent");
    expect(result.message).toContain("原定日期已过：整理材料");
    expect(result.message).not.toContain("可以在对应分组里说“待安排里的第几个今天下午”");
    expect(result.message).not.toContain("可以回“今天下午处理”“先不管”或“完成了”");
  });

  it("records proactive pullback progress and shelves stale overdue items", async () => {
    const seedStore = createMemorySeedLiteStore([
      { seedId: "seed_1", title: "整理材料", targetDate: "2026-05-13" },
      { seedId: "seed_2", title: "复盘设置", targetDate: "2026-05-12", pullbackCount: 2, lastPullbackAt: "2026-05-15" },
    ]);

    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-16",
      now: "2026-05-16T08:30:00+08:00",
      calendar: createCalendar([]),
      store: createMemoryProactiveMessageStore(),
      seedStore,
    });

    if (!result.sent) throw new Error("expected briefing to be sent");
    expect(result.message).toContain("原定日期已过：整理材料");
    expect(result.message).not.toContain("原定日期已过：复盘设置");
    expect(result.message).toContain("搁置区还有 1 件");
    await expect(seedStore.list()).resolves.toMatchObject([
      { seedId: "seed_1", title: "整理材料", pullbackCount: 1, lastPullbackAt: "2026-05-16" },
      { seedId: "seed_2", title: "复盘设置", status: "shelved", pullbackCount: 2, lastPullbackAt: "2026-05-15" },
    ]);
  });

  it("sends proactive daily briefings when only Seed Lite items exist", async () => {
    const result = await runProactiveBriefing({
      mode: "evening",
      today: "2026-05-14",
      now: "2026-05-14T21:30:00+08:00",
      calendar: createCalendar([]),
      store: createMemoryProactiveMessageStore(),
      seedStore: createMemorySeedLiteStore([{ seedId: "seed_1", title: "整理路演材料" }]),
    });

    expect(result).toEqual({
      ok: true,
      mode: "evening",
      sent: true,
      key: "briefing:evening:2026-05-15",
      deliveryMode: undefined,
      message: expect.stringContaining("晚报｜2026年5月15日 星期五\n明天没有安排日程。\n待处理工作台：\n目前还有这些待处理事项"),
    });
    if (result.sent) {
      expect(result.message).toContain("待推进：");
      expect(result.message).toContain("整理路演材料");
    }
  });

  it("adds pending schedule context to proactive daily briefings", async () => {
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([]),
      store: createMemoryProactiveMessageStore(),
      pendingState: {
        pending_schedule: {
          date: "2026-05-14",
          options: [
            {
              optionNumber: 1,
              items: [
                {
                  itemNumber: 1,
                  title: "拿币",
                  date: "2026-05-14",
                  startTime: "15:00",
                  durationMinutes: 30,
                },
              ],
            },
          ],
        },
      },
    });

    expect(result).toEqual({
      ok: true,
      mode: "morning",
      sent: true,
      key: "briefing:morning:2026-05-14",
      deliveryMode: undefined,
      message: expect.stringContaining("早报｜2026年5月14日 星期四\n今天没有日程。\n待处理工作台：\n目前还有这些待处理事项"),
    });
    if (result.sent) {
      expect(result.message).toContain("待确认：");
      expect(result.message).toContain("拿币（2026-05-14 15:00");
      expect(result.message).not.toContain("待确认里的排程推荐可以说“确认第 1 个推荐位”");
    }
  });

  it("空日程早报照常发送且当天只发送一次", async () => {
    const store = createMemoryProactiveMessageStore();
    const deliver = vi.fn().mockResolvedValue({ ok: true, mode: "wechat", message: "sent" });
    const input = {
      mode: "morning" as const,
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([]),
      store,
      delivery: { deliver },
      commit: true,
    };
    const result = await runProactiveBriefing(input);

    expect(result).toEqual({
      ok: true,
      mode: "morning",
      sent: true,
      key: "briefing:morning:2026-05-14",
      deliveryMode: "wechat",
      message: "早报｜2026年5月14日 星期四\n今天没有日程。",
    });
    expect(deliver).toHaveBeenCalledWith({ key: "briefing:morning:2026-05-14", mode: "morning", message: result.message });
    await expect(store.hasSent("briefing:morning:2026-05-14")).resolves.toBe(true);
    await expect(runProactiveBriefing(input)).resolves.toMatchObject({ sent: false, skippedReason: "duplicate" });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("空日程早报发送失败不标记成功且允许重试", async () => {
    const store = createMemoryProactiveMessageStore();
    const deliver = vi.fn()
      .mockResolvedValueOnce({ ok: false, mode: "wechat", message: "网络失败" })
      .mockResolvedValueOnce({ ok: true, mode: "wechat", message: "sent" });
    const input = {
      mode: "morning" as const,
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([]),
      store,
      delivery: { deliver },
      commit: true,
    };
    await expect(runProactiveBriefing(input)).resolves.toMatchObject({ ok: false, sent: false });
    await expect(store.hasSent("briefing:morning:2026-05-14")).resolves.toBe(false);
    await expect(runProactiveBriefing(input)).resolves.toMatchObject({ ok: true, sent: true });
    await expect(store.hasSent("briefing:morning:2026-05-14")).resolves.toBe(true);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("日历读取失败时不误报今天没有日程", async () => {
    const store = createMemoryProactiveMessageStore();
    const deliver = vi.fn();
    const calendar = createCalendar([]);
    calendar.listEvents = async () => ({ ok: false, code: "network_error", message: "读取失败" });
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar,
      store,
      delivery: { deliver },
      commit: true,
    });
    expect(result).toMatchObject({ ok: false, sent: false });
    expect(result.message).not.toContain("今天没有日程");
    expect(deliver).not.toHaveBeenCalled();
    await expect(store.hasSent("briefing:morning:2026-05-14")).resolves.toBe(false);
  });

  it("sends an evening briefing when tomorrow has no schedule", async () => {
    const store = createMemoryProactiveMessageStore();
    const result = await runProactiveBriefing({
      mode: "evening",
      today: "2026-05-14",
      now: "2026-05-14T21:30:00+08:00",
      calendar: createCalendar([]),
      store,
      commit: true,
    });

    expect(result).toEqual({
      ok: true,
      mode: "evening",
      sent: true,
      key: "briefing:evening:2026-05-15",
      message: "晚报｜2026年5月15日 星期五\n明天没有安排日程。",
    });
    await expect(store.hasSent("briefing:evening:2026-05-15")).resolves.toBe(true);
  });

  it("does not send the same proactive briefing twice", async () => {
    const store = createMemoryProactiveMessageStore(["briefing:morning:2026-05-14"]);
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([{ id: "evt_1", title: "投委会", start: "2026-05-14 09:00" }]),
      store,
      commit: true,
    });

    expect(result).toEqual({
      ok: true,
      mode: "morning",
      sent: false,
      skippedReason: "duplicate",
      key: "briefing:morning:2026-05-14",
      message: "这条主动消息已经发送过。",
    });
  });

  it("does not send reminder messages from the legacy proactive briefing path", async () => {
    const store = createMemoryProactiveMessageStore();
    const result = await runProactiveBriefing({
      mode: "reminder",
      today: "2026-05-14",
      now: "2026-05-14T08:20:00+08:00",
      calendar: createCalendar([{ id: "evt_due", title: "投委会", start: "2026-05-14 09:00" }]),
      store,
      commit: true,
    });

    expect(result).toEqual({
      ok: true,
      mode: "reminder",
      sent: false,
      skippedReason: "no_events",
      message: "微信提醒由提醒队列 dispatcher 处理，旧主动提醒入口不发送。",
    });
    await expect(store.hasSent("reminder:2026-05-14:evt_due:2026-05-14 09:00")).resolves.toBe(false);
  });

  it("prints a concise report", async () => {
    const report = formatProactiveBriefingReport({
      ok: true,
      mode: "morning",
      sent: true,
      key: "briefing:morning:2026-05-14",
      message: "早报｜2026年5月14日 星期四\n1. 2026年5月14日 星期四 09:00 投委会",
    });

    expect(report).toContain("Proactive briefing: passed");
    expect(report).toContain("Sent: yes");
    expect(report).toContain("Mode: morning");
    expect(report).not.toContain("FEISHU_APP_SECRET");
  });

  it("is exposed through package script", () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));

    expect(pkg.scripts["live:proactive-briefing"]).toBe("tsx src/live/proactive-briefing-cli.ts");
  });

  it("runs from the CLI without real Feishu or WeChat by default", () => {
    const result = spawnSync("npm", ["run", "live:proactive-briefing"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        PROACTIVE_MODE: "morning",
        PROACTIVE_TODAY: "2026-05-14",
        PROACTIVE_NOW: "2026-05-14T08:30:00+08:00",
      },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Proactive briefing: passed");
    expect(result.stdout).toContain("Sent: yes");
    expect(result.stdout + result.stderr).not.toContain("FEISHU_APP_SECRET");
    expect(result.stdout + result.stderr).not.toContain(`${"tracklog"}-${"agent"}/scripts/push-weixin-calendar.mjs`);
  });
});

function createCalendar(events: Array<{ id: string; title: string; start: string }>): DeterministicCalendarAdapter {
  return {
    async createEvent() {
      throw new Error("P5 proactive runner must not create events");
    },
    async listEvents(input) {
      const date = input.date || input.range?.startDate;
      return { ok: true, data: events.filter((event) => !date || event.start.startsWith(date)) };
    },
    async updateEvent() {
      throw new Error("P5 proactive runner must not update events");
    },
    async deleteEvent() {
      throw new Error("P5 proactive runner must not delete events");
    },
  };
}
