// P6 主动消息发送层测试：默认 dry-run，真实微信发送必须显式门禁。

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { DeterministicCalendarAdapter } from "../src/calendar-api/index.js";
import {
  createMemoryProactiveMessageStore,
  runProactiveBriefing,
} from "../src/live/proactive-briefing.js";
import {
  createDryRunProactiveDelivery,
  createFunctionProactiveDelivery,
  createOpenClawWeixinProactiveDelivery,
} from "../src/live/proactive-delivery.js";
import type { OpenClawCommandOptions } from "../src/live/proactive-delivery.js";

describe("proactive delivery", () => {
  it("passes optional command limits without changing existing command arguments", async () => {
    const commandOptions = { timeoutMs: 100, maxOutputBytes: 2048, killGraceMs: 10 };
    let received: OpenClawCommandOptions | undefined;
    const delivery = createOpenClawWeixinProactiveDelivery({
      accountId: "test-account",
      target: "test-target",
      commandOptions,
      runner: async (_command, _args, options) => {
        received = options;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    await expect(delivery.deliver({ key: "test", message: "测试正文", mode: "morning" })).resolves.toMatchObject({ ok: true });
    expect(received).toEqual(commandOptions);
  });

  it("dry-runs proactive messages without external sending", async () => {
    const delivery = createDryRunProactiveDelivery();

    const result = await delivery.deliver({
      key: "briefing:morning:2026-05-14",
      message: "早报｜2026年5月14日 星期四\n1. 09:00 投委会",
      mode: "morning",
    });

    expect(result).toEqual({
      ok: true,
      mode: "dry-run",
      message: "dry-run delivery completed",
    });
  });

  it("wraps an injected delivery function and returns its result", async () => {
    const delivery = createFunctionProactiveDelivery("fake-wechat", async (input) => ({
      ok: true,
      mode: "fake-wechat",
      message: `sent:${input.key}`,
    }));

    await expect(
      delivery.deliver({
        key: "reminder:2026-05-14:evt_1:2026-05-14 09:00",
        message: "日程提醒｜2026年5月14日 星期四\n30 分钟内：09:00 投委会",
        mode: "reminder",
      }),
    ).resolves.toEqual({
      ok: true,
      mode: "fake-wechat",
      message: "sent:reminder:2026-05-14:evt_1:2026-05-14 09:00",
    });
  });

  it("builds OpenClaw Weixin send command with explicit account and target", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const delivery = createOpenClawWeixinProactiveDelivery({
      openclawPath: "/home/example/.openclaw/bin/openclaw",
      accountId: "106501ee843a-im-bot",
      target: "user@im.wechat",
      run: async (command, args) => {
        calls.push({ command, args });
        return { status: 0, stdout: JSON.stringify({ action: "send", channel: "openclaw-weixin" }), stderr: "" };
      },
    });

    await expect(
      delivery.deliver({
        key: "briefing:morning:2026-05-14",
        message: "早报｜2026年5月14日 星期四\n1. 09:00 投委会",
        mode: "morning",
      }),
    ).resolves.toEqual({
      ok: true,
      mode: "wechat",
      message: "openclaw weixin delivery completed",
    });

    expect(calls).toEqual([
      {
        command: "/home/example/.openclaw/bin/openclaw",
        args: [
          "message",
          "send",
          "--channel",
          "openclaw-weixin",
          "--account",
          "106501ee843a-im-bot",
          "--target",
          "user@im.wechat",
          "--message",
          "早报｜2026年5月14日 星期四\n1. 09:00 投委会",
          "--json",
        ],
      },
    ]);
  });

  it("falls back to the local Weixin API when OpenClaw CLI does not know the plugin channel", async () => {
    const root = join(tmpdir(), `navi-openclaw-weixin-${Date.now()}`);
    const accountId = "106501ee843a-im-bot";
    const target = "user@im.wechat";
    mkdirSync(join(root, "openclaw-weixin", "accounts"), { recursive: true });
    mkdirSync(join(root, "extensions", "openclaw-weixin"), { recursive: true });
    writeFileSync(
      join(root, "openclaw-weixin", "accounts", `${accountId}.json`),
      JSON.stringify({ baseUrl: "https://weixin.example.test/api", token: "token-1" }),
      "utf8",
    );
    writeFileSync(
      join(root, "openclaw-weixin", "accounts", `${accountId}.context-tokens.json`),
      JSON.stringify({ [target]: "context-token-1" }),
      "utf8",
    );
    writeFileSync(join(root, "extensions", "openclaw-weixin", "package.json"), JSON.stringify({ version: "2.1.8" }), "utf8");
    const requests: Array<{ url: string; body: string; headers: Record<string, string> }> = [];

    const delivery = createOpenClawWeixinProactiveDelivery({
      openclawPath: join(root, "bin", "openclaw"),
      openclawHome: root,
      accountId,
      target,
      run: async () => ({ status: 1, stdout: "", stderr: "Error: Unknown channel: openclaw-weixin" }),
      directFetch: async (url, init) => {
        requests.push({
          url,
          body: String(init.body || ""),
          headers: init.headers as Record<string, string>,
        });
        return { ok: true, status: 200, text: async () => JSON.stringify({ ret: 0 }) };
      },
    });

    await expect(
      delivery.deliver({
        key: "briefing:evening:2026-06-21",
        message: "晚报｜2026年6月21日 星期日",
        mode: "evening",
      }),
    ).resolves.toEqual({
      ok: true,
      mode: "wechat",
      message: "openclaw weixin direct delivery completed",
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://weixin.example.test/api/ilink/bot/sendmessage");
    expect(requests[0]?.headers.Authorization).toBe("Bearer token-1");
    const body = JSON.parse(requests[0]?.body || "{}");
    expect(body.msg.to_user_id).toBe(target);
    expect(body.msg.context_token).toBe("context-token-1");
    expect(body.msg.item_list).toEqual([{ type: 1, text_item: { text: "晚报｜2026年6月21日 星期日" } }]);
  });

  it("marks sent only after delivery succeeds", async () => {
    const store = createMemoryProactiveMessageStore();
    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([{ id: "evt_1", title: "投委会", start: "2026-05-14 09:00" }]),
      store,
      commit: true,
      delivery: createDryRunProactiveDelivery(),
    });

    expect(result.sent).toBe(true);
    await expect(store.hasSent("briefing:morning:2026-05-14")).resolves.toBe(true);
  });

  it("does not mark sent when delivery fails", async () => {
    const store = createMemoryProactiveMessageStore();
    const delivery = createFunctionProactiveDelivery("fake-wechat", async () => ({
      ok: false,
      mode: "fake-wechat",
      message: "send failed",
    }));

    const result = await runProactiveBriefing({
      mode: "morning",
      today: "2026-05-14",
      now: "2026-05-14T08:30:00+08:00",
      calendar: createCalendar([{ id: "evt_1", title: "投委会", start: "2026-05-14 09:00" }]),
      store,
      commit: true,
      delivery,
    });

    expect(result).toMatchObject({ ok: false, sent: false, message: "没有发送成功：send failed" });
    await expect(store.hasSent("briefing:morning:2026-05-14")).resolves.toBe(false);
  });

  it("CLI remains dry-run by default and does not require WeChat send env", () => {
    const result = spawnSync("npm", ["run", "live:proactive-briefing"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        PROACTIVE_MODE: "morning",
        PROACTIVE_TODAY: "2026-05-14",
        PROACTIVE_NOW: "2026-05-14T08:30:00+08:00",
        PROACTIVE_COMMIT: "1",
      },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Delivery: dry-run");
    expect(result.stdout + result.stderr).not.toContain("push-weixin-calendar.mjs");
  });

  it("CLI fails closed before sending when real-read and recipient prerequisites are missing", () => {
    const result = spawnSync("npm", ["run", "live:proactive-briefing"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        PROACTIVE_MODE: "morning",
        PROACTIVE_TODAY: "2026-05-14",
        PROACTIVE_NOW: "2026-05-14T08:30:00+08:00",
        PROACTIVE_DELIVERY_MODE: "wechat",
        LIVE_PROACTIVE_ENABLE_WECHAT_SEND: "1",
        LIVE_PROACTIVE_ENABLE_REAL_READ: "0",
        PROACTIVE_WECHAT_TARGET: "",
        PROACTIVE_WECHAT_ACCOUNT_ID: "",
      },
    });

    expect(result.status).toBe(1);
    // 真实读取门禁先于收件目标检查，前置条件不齐时不能构建真实发送器。
    expect(result.stdout + result.stderr).toContain("未启用真实日历读取，不能发送微信早晚报。");
    expect(result.stdout).toContain("Sent: no");
    expect(result.stdout).not.toContain("Delivery: wechat");
    expect(result.stdout + result.stderr).not.toContain("WECHAT_ENTRY_SECRET");
  });

  it("CLI fails closed when real WeChat send is requested without the explicit enable gate", () => {
    const result = spawnSync("npm", ["run", "live:proactive-briefing"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        PROACTIVE_MODE: "morning",
        PROACTIVE_TODAY: "2026-05-14",
        PROACTIVE_NOW: "2026-05-14T08:30:00+08:00",
        PROACTIVE_DELIVERY_MODE: "wechat",
      },
    });

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("缺少 LIVE_PROACTIVE_ENABLE_WECHAT_SEND=1");
    expect(result.stdout + result.stderr).not.toContain("WECHAT_ENTRY_SECRET");
  });
});

function createCalendar(events: Array<{ id: string; title: string; start: string }>): DeterministicCalendarAdapter {
  return {
    async createEvent() {
      throw new Error("delivery tests must not create events");
    },
    async listEvents(input) {
      const date = input.date || input.range?.startDate;
      return { ok: true, data: events.filter((event) => !date || event.start.startsWith(date)) };
    },
    async updateEvent() {
      throw new Error("delivery tests must not update events");
    },
    async deleteEvent() {
      throw new Error("delivery tests must not delete events");
    },
  };
}
