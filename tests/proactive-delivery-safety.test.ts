// 主动发送故障定向测试：只读写临时账号替身，HTTP 和命令均注入，禁止真实发送。

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeterministicCalendarAdapter } from "../src/calendar-api/index.js";
import { createMemoryProactiveMessageStore, runProactiveBriefing } from "../src/live/proactive-briefing.js";
import {
  createOpenClawWeixinProactiveDelivery,
  type OpenClawCommandResult,
  type OpenClawWeixinDeliveryInput,
  type OpenClawWeixinDirectFetch,
} from "../src/live/proactive-delivery.js";

const accountId = "private-account";
const target = "private-target";
const token = "private-account-token";
const contextToken = "private-context-token";
const message = { key: "test", mode: "morning", message: "私密正文不要外泄" };
const secrets = [accountId, target, token, contextToken, message.message];
const rawError = secrets.join(" ");
const unknownChannel = { status: 1, stdout: "", stderr: "Error: Unknown channel: openclaw-weixin" };

// 创建和插件目录布局一致的离线账号替身，不读取真实账号。
function createAccount(): string {
  const root = mkdtempSync(join(tmpdir(), "navi-delivery-safety-"));
  const accounts = join(root, "openclaw-weixin", "accounts");
  mkdirSync(accounts, { recursive: true });
  writeFileSync(join(accounts, `${accountId}.json`), JSON.stringify({ baseUrl: "https://offline.example.test", token }), "utf8");
  writeFileSync(join(accounts, `${accountId}.context-tokens.json`), JSON.stringify({ [target]: contextToken }), "utf8");
  return root;
}

// 生成固定模拟响应，原生 fetch 会被测试门禁拒绝。
function response(text: string, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: vi.fn(async () => text) };
}

describe("主动发送故障保护", () => {
  let openclawHome: string;
  beforeEach(() => {
    openclawHome = createAccount();
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("测试禁止访问真实 API"); }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 返回仅允许未知通道触发直发的发送器，并记录每次模拟传输。
  function delivery(directFetch: OpenClawWeixinDirectFetch, overrides: Partial<OpenClawWeixinDeliveryInput> = {}) {
    const run = vi.fn(async () => unknownChannel);
    return { run, sender: createOpenClawWeixinProactiveDelivery({ accountId, target, openclawHome, run, directFetch, ...overrides }) };
  }

  it("显式 direct 读取现有账号和目标上下文，不调用任何命令运行器", async () => {
    const run = vi.fn(async () => { throw new Error("direct 不应启动命令"); });
    const runner = vi.fn(async () => { throw new Error("direct 不应启动兼容运行器"); });
    const directFetch = vi.fn<OpenClawWeixinDirectFetch>(async () => response('{"ret":0}'));
    const { sender } = delivery(directFetch, { transport: "direct", run, runner });
    expect(await sender.deliver(message)).toEqual({ ok: true, mode: "wechat", message: "openclaw weixin direct delivery completed" });
    expect(run).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
    const [url, init] = directFetch.mock.calls[0];
    expect(url).toBe("https://offline.example.test/ilink/bot/sendmessage");
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(init.body).msg).toMatchObject({
      to_user_id: target,
      context_token: contextToken,
      item_list: [{ type: 1, text_item: { text: message.message } }],
    });
  });

  it("显式 cli 仍只运行命令，正常成功时不直发", async () => {
    const run = vi.fn(async () => ({ status: 0, stdout: "", stderr: "" }));
    const directFetch = vi.fn(async () => response('{"ret":0}'));
    expect(await delivery(directFetch, { transport: "cli", run }).sender.deliver(message)).toMatchObject({ ok: true });
    expect(run).toHaveBeenCalledOnce();
    expect(directFetch).not.toHaveBeenCalled();
  });

  it.each(["fetch", "text", "http", "provider", "invalid-json"])(
    "direct 的 %s 失败不切换 CLI，不再次请求", async (kind) => {
      const run = vi.fn(async () => ({ status: 0, stdout: "", stderr: "" }));
      const runner = vi.fn(async () => ({ status: 0, stdout: "", stderr: "" }));
      const directFetch = vi.fn(async () => {
        if (kind === "fetch") throw new Error(rawError + " unknown channel: openclaw-weixin");
        if (kind === "text") return { ...response(""), text: async () => { throw new Error(rawError); } };
        if (kind === "http") return response(rawError, 503);
        if (kind === "provider") return response(JSON.stringify({ ret: -14, errmsg: rawError }));
        return response(rawError);
      });
      const result = await delivery(directFetch, { transport: "direct", run, runner }).sender.deliver(message);
      expect(result.ok).toBe(false);
      for (const secret of secrets) expect(result.message).not.toContain(secret);
      expect(run).not.toHaveBeenCalled();
      expect(runner).not.toHaveBeenCalled();
      expect(directFetch).toHaveBeenCalledOnce();
    },
  );

  it("direct 账号文件缺失时不启动 CLI 或请求 API", async () => {
    const directFetch = vi.fn(async () => response('{"ret":0}'));
    const { sender, run } = delivery(directFetch, { transport: "direct", accountId: "missing-account" });
    expect(await sender.deliver(message)).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
  });

  it("direct 正文读取超时不启动 CLI、不重发", async () => {
    vi.useFakeTimers();
    let reached: () => void = () => {};
    const ready = new Promise<void>((resolve) => { reached = resolve; });
    const directFetch = vi.fn<OpenClawWeixinDirectFetch>(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        reached();
        return new Promise(() => {});
      },
    }));
    const { sender, run } = delivery(directFetch, { transport: "direct", directTimeoutMs: 25 });
    const pending = sender.deliver(message);
    await ready;
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({ ok: false, message: "微信直发失败：请求或响应读取超时，发送结果未知。" });
    expect(run).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("无效 transport 配置不启动任何发送方式", async () => {
    const directFetch = vi.fn(async () => response('{"ret":0}'));
    const { sender, run } = delivery(directFetch, { transport: "invalid" as OpenClawWeixinDeliveryInput["transport"] });
    expect(await sender.deliver(message)).toMatchObject({ ok: false, message: "微信发送失败：发送通道配置无效。" });
    expect(run).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", "[{}]", "0", '"ok"', '{"ret":"0"}', '{"ret":null}', '{"ret":false}', '{"ret":{}}', '{"ret":1}', '{"errcode":0}', '{"message":"sent"}', "not-json"])(
    "缺失或无效回执返回未确认且只请求一次：%s", async (body) => {
      const directFetch = vi.fn(async () => response(body));
      const { sender, run } = delivery(directFetch);
      expect(await sender.deliver(message)).toMatchObject({ ok: false, mode: "wechat" });
      expect(run).toHaveBeenCalledOnce();
      expect(directFetch).toHaveBeenCalledOnce();
    },
  );

  it.each(['{"ret":0}', "{}", " { } \n", "", " \r\n\t"])("按插件约定兼容成功回执：%j", async (body) => {
    const directFetch = vi.fn(async () => response(body));
    expect(await delivery(directFetch).sender.deliver(message)).toMatchObject({ ok: true });
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it.each(['{"ret":0}', "{}", ""])("HTTP 失败不能因正文 %j 判为成功", async (body) => {
    const directFetch = vi.fn(async () => response(body, 503));
    const { sender, run } = delivery(directFetch, { transport: "direct" });
    expect(await sender.deliver(message)).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it("显式 pluginVersion 优先于旧 extensions 目录中的版本", async () => {
    const pluginDir = join(openclawHome, "extensions", "openclaw-weixin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "package.json"), JSON.stringify({ version: "2.1.8" }), "utf8");
    const directFetch = vi.fn<OpenClawWeixinDirectFetch>(async () => response("{}"));
    const { sender, run } = delivery(directFetch, { transport: "direct", pluginVersion: " 2.4.3 " });
    expect(await sender.deliver(message)).toMatchObject({ ok: true });
    expect(JSON.parse(directFetch.mock.calls[0][1].body).base_info.channel_version).toBe("2.4.3");
    expect(run).not.toHaveBeenCalled();
  });

  it("没有 pluginVersion 时兼容原 extensions 目录读取", async () => {
    const pluginDir = join(openclawHome, "extensions", "openclaw-weixin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "package.json"), JSON.stringify({ version: "2.1.8" }), "utf8");
    const directFetch = vi.fn<OpenClawWeixinDirectFetch>(async () => response("{}"));
    expect(await delivery(directFetch, { transport: "direct" }).sender.deliver(message)).toMatchObject({ ok: true });
    expect(JSON.parse(directFetch.mock.calls[0][1].body).base_info.channel_version).toBe("2.1.8");
  });

  it.each(["{}", " \n"])("空回执 %j 成功后登记去重，下一分钟不再发送", async (body) => {
    const directFetch = vi.fn(async () => response(body));
    const { sender, run } = delivery(directFetch, { transport: "direct", pluginVersion: "2.4.3" });
    const calendar: DeterministicCalendarAdapter = {
      async listEvents() { return { ok: true, data: [] }; },
      async createEvent() { throw new Error("测试禁止创建日程"); },
      async updateEvent() { throw new Error("测试禁止修改日程"); },
      async deleteEvent() { throw new Error("测试禁止删除日程"); },
    };
    const input = {
      mode: "morning" as const,
      today: "2026-10-08",
      now: "2026-10-08T08:30:00+08:00",
      calendar,
      store: createMemoryProactiveMessageStore(),
      delivery: sender,
      commit: true,
    };
    expect(await runProactiveBriefing(input)).toMatchObject({ ok: true, sent: true });
    expect(await runProactiveBriefing({ ...input, now: "2026-10-08T08:31:00+08:00" })).toMatchObject({
      ok: true, sent: false, skippedReason: "duplicate",
    });
    expect(directFetch).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["fetch", "text", "http", "provider", "invalid-json"])("%s 错误不回传账号、凭据或正文", async (kind) => {
    const directFetch = vi.fn(async () => {
      if (kind === "fetch") throw new Error(rawError);
      if (kind === "text") return { ...response(""), text: async () => { throw new Error(rawError); } };
      if (kind === "http") return response(rawError, 503);
      if (kind === "provider") return response(JSON.stringify({ ret: -14, errmsg: rawError }));
      return response(rawError);
    });
    const result = await delivery(directFetch).sender.deliver(message);
    expect(result.ok).toBe(false);
    for (const secret of secrets) expect(result.message).not.toContain(secret);
    expect(directFetch).toHaveBeenCalledOnce();
  });

  it("HTTP 错误不读取供应商正文", async () => {
    const reply = response(rawError, 503);
    const result = await delivery(async () => reply).sender.deliver(message);
    expect(result.message).toContain("HTTP 503");
    expect(reply.text).not.toHaveBeenCalled();
  });

  it("账号文件异常不回传路径或原文，也不请求 API", async () => {
    writeFileSync(join(openclawHome, "openclaw-weixin", "accounts", `${accountId}.json`), rawError, "utf8");
    const directFetch = vi.fn(async () => response('{"ret":0}'));
    const result = await delivery(directFetch).sender.deliver(message);
    expect(result.ok).toBe(false);
    for (const secret of [...secrets, openclawHome]) expect(result.message).not.toContain(secret);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it.each(["headers", "body", "abort-rejection"])("%s 卡住时截止时间仍生效，忽略取消也不重发", async (phase) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let reached: () => void = () => {};
    const ready = new Promise<void>((resolve) => { reached = resolve; });
    const directFetch = vi.fn<OpenClawWeixinDirectFetch>(async (_url, init) => {
      signal = init.signal;
      if (phase === "headers") {
        reached();
        return new Promise(() => {});
      }
      return { ok: true, status: 200, text: async () => {
        reached();
        return new Promise<string>((_resolve, reject) => {
          if (phase === "abort-rejection") signal?.addEventListener("abort", () => reject(new Error(rawError)), { once: true });
        });
      } };
    });
    const pending = delivery(directFetch, { directTimeoutMs: 25 }).sender.deliver(message);
    await ready;
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({ ok: false, message: "微信直发失败：请求或响应读取超时，发送结果未知。" });
    expect(signal?.aborted).toBe(true);
    expect(directFetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("正常响应结束后不再触发取消", async () => {
    let signal: AbortSignal | undefined;
    const result = await delivery(async (_url, init) => {
      signal = init.signal;
      return response('{"ret":0}');
    }).sender.deliver(message);
    expect(result.ok).toBe(true);
    expect(signal?.aborted).toBe(false);
  });

  it("请求和正文读取共享截止时间，正文阶段不重置计时", async () => {
    vi.useFakeTimers();
    let reached: () => void = () => {};
    const ready = new Promise<void>((resolve) => { reached = resolve; });
    const directFetch = vi.fn<OpenClawWeixinDirectFetch>(async () => {
      reached();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      return { ok: true, status: 200, text: () => new Promise(() => {}) };
    });
    const pending = delivery(directFetch, { directTimeoutMs: 25 }).sender.deliver(message);
    await ready;
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({ ok: false, message: "微信直发失败：请求或响应读取超时，发送结果未知。" });
    expect(directFetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时后迟到的请求响应不会继续读正文或重发", async () => {
    vi.useFakeTimers();
    const reply = response('{"ret":0}');
    let respond: (value: typeof reply) => void = () => {};
    let reached: () => void = () => {};
    const ready = new Promise<void>((resolve) => { reached = resolve; });
    const directFetch = vi.fn<OpenClawWeixinDirectFetch>(async () => {
      reached();
      return new Promise((resolve) => { respond = resolve; });
    });
    const pending = delivery(directFetch, { directTimeoutMs: 25 }).sender.deliver(message);
    await ready;
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({ ok: false });
    respond(reply);
    await vi.advanceTimersByTimeAsync(0);
    expect(reply.text).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, NaN, Infinity, 2_147_483_648])("无效直发超时不请求 API：%s", async (directTimeoutMs) => {
    const directFetch = vi.fn(async () => response('{"ret":0}'));
    expect(await delivery(directFetch, { directTimeoutMs }).sender.deliver(message)).toMatchObject({ ok: false });
    expect(directFetch).not.toHaveBeenCalled();
  });

  it.each<OpenClawCommandResult>([
    { status: 1, stdout: rawError, stderr: "network timeout" },
    { status: 1, stdout: rawError, stderr: "unknown channel: other-channel" },
    { status: 1, stdout: "", stderr: rawError },
    { ...unknownChannel, status: null },
    { ...unknownChannel, failure: "timeout" },
    { ...unknownChannel, failure: "output-limit" },
    { ...unknownChannel, failure: "spawn-error" },
    { ...unknownChannel, failure: "invalid-config" },
  ])("命令失败或结果未知不转直发：%j", async (commandResult) => {
    const directFetch = vi.fn(async () => response('{"ret":0}'));
    const result = await delivery(directFetch, { run: async () => commandResult }).sender.deliver(message);
    expect(result.ok).toBe(false);
    for (const secret of secrets) expect(result.message).not.toContain(secret);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it("注入运行器抛异常不泄露原文且不转直发", async () => {
    const directFetch = vi.fn(async () => response('{"ret":0}'));
    const run = vi.fn(async () => { throw new Error(rawError + " unknown channel: openclaw-weixin"); });
    const result = await delivery(directFetch, { run }).sender.deliver(message);
    expect(result.ok).toBe(false);
    for (const secret of secrets) expect(result.message).not.toContain(secret);
    expect(run).toHaveBeenCalledOnce();
    expect(directFetch).not.toHaveBeenCalled();
  });
});
