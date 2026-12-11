// 提醒未知回执回归：发送、账号和队列文件全部使用替身，不访问真实账户或发送消息。
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as recurringSeries from "../src/wechat-reminder/recurring-series.js";
import { createMemoryWechatReminderStore, buildWechatReminderJobs, dispatchDueWechatReminders, inspectWechatReminderStatus, type WechatReminderStore } from "../src/wechat-reminder/index.js";
import { formatCalendarEventLine } from "../src/reply/event-format.js";
import type { ProactiveDelivery, OpenClawWeixinDeliveryInput } from "../src/live/proactive-delivery.js";

const now = "2026-10-30T05:30:00Z";
const job = buildWechatReminderJobs({ id: "fixture-event", title: "内存会议", start: "2026-10-30 14:00" }, [45])[0];

// 载入真实源码但替换文件和命令依赖，防止测试读取真实账号或执行 CLI。
function loadVirtualModule(file: string, extra: Record<string, unknown>, fsModule: unknown) {
  const nativeRequire = createRequire(import.meta.url);
  const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} as any };
  const require = (name: string) => name === "node:fs/promises" ? fsModule : Object.hasOwn(extra, name) ? extra[name] : nativeRequire(name);
  runInNewContext("(function(require, module, exports) {" + code + "\n})", { Buffer, structuredClone, console, AbortController, setTimeout, clearTimeout, fetch: () => { throw new Error("禁止真实网络"); } })(require, module, module.exports);
  return module.exports;
}

// 账号读取只返回人工夹具；发送请求只能进入测试提供的 directFetch。
function virtualDelivery(options: Partial<OpenClawWeixinDeliveryInput> = {}): ProactiveDelivery {
  const module = loadVirtualModule("live/proactive-delivery.ts", { "./proactive-command.js": { runOpenClawCommand: async () => { throw new Error("禁止真实命令"); } } }, { readFile: async (path: string) => path.endsWith(".context-tokens.json") ? JSON.stringify({ fixture: "fixture-context" }) : JSON.stringify({ baseUrl: "https://fixture.invalid", token: "fixture-token" }) });
  return module.createOpenClawWeixinProactiveDelivery({ openclawHome: "/virtual", accountId: "fixture", target: "fixture", pluginVersion: "fixture", transport: "direct", ...options });
}

// 文件队列也由真实实现操作内存Map，重建store代表进程重载。
function virtualFileStore() {
  const files = new Map<string, string>();
  const fsModule = {
    async mkdir() {},
    async readFile(path: string) { if (!files.has(path)) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return files.get(path)!; },
    async writeFile(path: string, value: string) { files.set(path, value); },
    async rename(from: string, to: string) { files.set(to, files.get(from)!); files.delete(from); },
    async rm(path: string) { files.delete(path); },
  };
  const module = loadVirtualModule("wechat-reminder/index.ts", { "proper-lockfile": { lock: async () => async () => {} }, "../reply/event-format.js": { formatCalendarEventLine }, "./recurring-series.js": recurringSeries }, fsModule);
  return () => module.createFileWechatReminderStore("/virtual/jobs.json") as WechatReminderStore;
}

describe("真实发送器区分未知回执", () => {
  it.each(["network", "read", "timeout", "invalid-json", "missing-receipt", "http"])("%s不会被归为可直接重试的明确失败", async kind => {
    const delivery = virtualDelivery({ directTimeoutMs: 10, directFetch: async () => {
      if (kind === "network") throw new Error("模拟发出后的网络中断");
      return { ok: kind !== "http", status: kind === "http" ? 503 : 200, text: async () => {
        if (kind === "read") throw new Error("模拟回执读取中断");
        if (kind === "timeout") return new Promise<string>(() => {});
        return kind === "invalid-json" ? "bad-json" : "null";
      } };
    } });
    const result = await delivery.deliver({ key: job.jobId, mode: "wechat-reminder", message: "内存消息" });
    expect(result).toMatchObject({ ok: false, deliveryUncertain: true });
  });

  it.each(["timeout", "output-limit", "spawn-error"] as const)("CLI %s也保留未知发送结果", async failure => {
    const delivery = virtualDelivery({ transport: "cli", run: async () => ({ status: null, stdout: "", stderr: "", failure }) });
    expect(await delivery.deliver({ key: job.jobId, mode: "wechat-reminder", message: "内存消息" })).toMatchObject({ ok: false, deliveryUncertain: true });
  });

  it("发送前配置无效和明确ret拒绝仍属于已知失败", async () => {
    const noRequest = vi.fn(async () => { throw new Error("不应发送"); });
    expect(await virtualDelivery({ directTimeoutMs: 0, directFetch: noRequest }).deliver({ key: job.jobId, mode: "wechat-reminder", message: "内存消息" })).toMatchObject({ ok: false });
    expect(noRequest).not.toHaveBeenCalled();
    const rejected = await virtualDelivery({ directFetch: async () => ({ ok: true, status: 200, text: async () => '{"ret":123}' }) }).deliver({ key: job.jobId, mode: "wechat-reminder", message: "内存消息" });
    expect(rejected.ok).toBe(false);
    expect((rejected as { deliveryUncertain?: boolean }).deliveryUncertain).not.toBe(true);
  });
});

describe("队列暂停未知发送而保留明确失败重试", () => {
  it("消息已发出但回执丢失时，下一轮不再次发送", async () => {
    const store = createMemoryWechatReminderStore([job]);
    const deliver = vi.fn(async () => ({ ok: false as const, mode: "wechat", message: "回执丢失", deliveryUncertain: true }));
    await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
    await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await store.list()).toMatchObject([{ status: "failed", deliveryUncertain: true }]);
    const status = await inspectWechatReminderStatus({ store, now });
    expect(status.failed).toBe(1);
    expect(status.failedJobs[0].lastError).toContain("暂停自动重发");
  });

  it("未知标记经虚拟文件保存和重载后继续生效", async () => {
    const reload = virtualFileStore();
    const store = reload();
    await store.addMany([job]);
    const deliver = vi.fn(async () => ({ ok: false as const, mode: "wechat", message: "未知", deliveryUncertain: true }));
    await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
    const recovered = reload();
    await dispatchDueWechatReminders({ store: recovered, now, delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await recovered.list()).toMatchObject([{ status: "failed", deliveryUncertain: true }]);
  });

  it("明确失败和旧failed记录保留正常重试", async () => {
    for (const initial of [job, { ...job, status: "failed" as const, lastError: "历史明确失败" }]) {
      const store = createMemoryWechatReminderStore([initial]);
      const deliver = vi.fn().mockResolvedValueOnce({ ok: false, mode: "wechat", message: "明确未发送" }).mockResolvedValueOnce({ ok: true, mode: "wechat", message: "已发送" });
      await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
      expect((await store.list())[0].status).toBe("failed");
      expect(await dispatchDueWechatReminders({ store, now, delivery: { deliver } })).toEqual({ ok: true, sent: 1, failed: 0 });
      expect(deliver).toHaveBeenCalledTimes(2);
    }
  });

  it("同内容的新job不能覆盖未知记录后触发重发", async () => {
    const store = createMemoryWechatReminderStore([job]);
    const deliver = vi.fn(async () => ({ ok: false as const, mode: "wechat", message: "未知", deliveryUncertain: true }));
    await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
    await store.addMany([{ ...job, jobId: "another-job", eventId: "another-event" }]);
    await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await store.list()).toMatchObject([{ jobId: job.jobId, deliveryUncertain: true }]);
  });

  it("成功及dry-run行为保持原样", async () => {
    const store = createMemoryWechatReminderStore([job]);
    const dry = vi.fn(async () => ({ ok: true as const, mode: "dry-run", message: "模拟" }));
    await dispatchDueWechatReminders({ store, now, delivery: { deliver: dry } });
    expect(await store.list()).toMatchObject([{ status: "pending" }]);
    const deliver = vi.fn(async () => ({ ok: true as const, mode: "wechat", message: "已发送" }));
    await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
    await dispatchDueWechatReminders({ store, now, delivery: { deliver } });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
