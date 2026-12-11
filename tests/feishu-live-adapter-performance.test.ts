// 飞书缓存与超时回归：只使用内存替身，覆盖凭据复用、并发刷新和写入不确定性。

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTenantAccessToken, fetchTenantAccessTokenWithExpiry } from "../src/calendar/feishu/auth.js";
import { createFeishuHttpTransport } from "../src/calendar/feishu/http-transport.js";
import { createLiveFeishuCalendarAdapter } from "../src/calendar/feishu/live-adapter.js";
import type { CreateLiveFeishuCalendarAdapterInput } from "../src/calendar/feishu/live-adapter.js";

const config = { appId: "test-app", appSecret: "test-secret", calendarId: "test-calendar", timezone: "Asia/Shanghai" };
const event = { title: "测试日程", date: "2026-10-01", startTime: "09:00" };
const calendarBody = { code: 0, data: { items: [], has_more: false, event: { event_id: "event-1", summary: "测试日程" } } };

// 构造内存 JSON 响应，不访问真实服务。
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

// 用可控时钟和请求计数组装隔离测试环境。
function harness(expire: unknown = 100) {
  let time = 0;
  let count = 0;
  let authReply: () => Promise<Response> = async () => json({ code: 0, tenant_access_token: `token-${count}`, expire });
  const authorizations: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes("/tenant_access_token/internal")) {
      count += 1;
      return authReply();
    }
    authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
    return json(calendarBody);
  });
  return {
    input: { config, fetch: fetchImpl, now: () => time },
    fetchImpl,
    authorizations,
    tokenCount: () => count,
    setTime: (value: number) => { time = value; },
    setReply: (reply: () => Promise<Response>) => { authReply = reply; },
  };
}

// 保留创建失败的测试诊断，同时简化成功路径调用。
async function adapter(input: CreateLiveFeishuCalendarAdapterInput) {
  const result = await createLiveFeishuCalendarAdapter(input);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

afterEach(() => { vi.useRealTimers(); });

describe("Feishu instance token cache", () => {
  it("reuses the startup token for every operation and refreshes before expiry", async () => {
    const h = harness();
    const live = await adapter(h.input);
    await live.createEvent(event);
    await live.listEvents({ date: event.date });
    await live.updateEvent({ eventId: "event-1", patch: { title: "修改" } });
    await live.deleteEvent({ eventId: "event-1" });
    h.setTime(89_999);
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(1);
    expect(h.authorizations).toEqual(Array(5).fill("Bearer token-1"));
    h.setTime(90_000);
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(2);
    expect(h.authorizations.at(-1)).toBe("Bearer token-2");
    h.setTime(1_000_000);
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(3);
  });

  it("caps the refresh margin at one minute for a long-lived token", async () => {
    const h = harness(7200);
    const live = await adapter(h.input);
    h.setTime(7_139_999);
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(1);
    h.setTime(7_140_000);
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(2);
  });

  it("shares exactly one in-flight refresh across concurrent reads and writes", async () => {
    const h = harness();
    const live = await adapter(h.input);
    h.setTime(90_000);
    let complete!: (response: Response) => void;
    h.setReply(() => new Promise((resolve) => { complete = resolve; }));
    const operations = [
      live.listEvents({ date: event.date }), live.createEvent(event),
      live.updateEvent({ eventId: "event-1", patch: { title: "修改" } }), live.deleteEvent({ eventId: "event-1" }),
    ];
    expect(h.tokenCount()).toBe(2);
    expect(h.authorizations).toHaveLength(0);
    complete(json({ code: 0, tenant_access_token: "shared", expire: 100 }));
    expect((await Promise.all(operations)).every((result) => result.ok)).toBe(true);
    expect(h.authorizations).toEqual(Array(4).fill("Bearer shared"));
  });

  it("does not share cached credentials between adapter instances", async () => {
    const h = harness();
    const first = await adapter(h.input);
    const second = await adapter({ ...h.input, config: { ...config, appId: "another-app" } });
    await first.listEvents({ date: event.date });
    await second.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(2);
    expect(h.authorizations).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it.each([undefined, null, 0, -1, "7200", "", Number.MAX_VALUE])("does not cache an unusable expire value: %s", async (expire) => {
    const h = harness();
    h.setReply(async () => json({ code: 0, tenant_access_token: "uncached", expire }));
    const live = await adapter(h.input);
    await live.listEvents({ date: event.date });
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(3);
  });

  it("accounts for authentication latency when deciding the refresh deadline", async () => {
    const h = harness();
    h.setReply(async () => {
      h.setTime(50_000);
      return json({ code: 0, tenant_access_token: "delayed", expire: 100 });
    });
    const live = await adapter(h.input);
    h.setTime(94_999);
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(1);
    h.setReply(async () => json({ code: 0, tenant_access_token: "fresh", expire: 100 }));
    h.setTime(95_000);
    await live.listEvents({ date: event.date });
    expect(h.tokenCount()).toBe(2);
  });

  it("rejects a token that has already expired during authentication", async () => {
    const h = harness();
    h.setReply(async () => {
      h.setTime(1000);
      return json({ code: 0, tenant_access_token: "expired", expire: 1 });
    });
    expect(await createLiveFeishuCalendarAdapter(h.input)).toMatchObject({ ok: false, code: "api_error" });
    expect(h.authorizations).toHaveLength(0);
  });

  it("shares refresh failure without falling back to old tokens and allows a later request", async () => {
    const h = harness();
    const live = await adapter(h.input);
    h.setTime(90_000);
    h.setReply(async () => json({ code: 999, msg: "test-secret" }));
    const results = await Promise.all([live.createEvent(event), live.listEvents({ date: event.date })]);
    expect(results.every((result) => !result.ok)).toBe(true);
    expect(JSON.stringify(results)).not.toContain("test-secret");
    expect(h.tokenCount()).toBe(2);
    expect(h.authorizations).toHaveLength(0);
    h.setReply(async () => json({ code: 0, tenant_access_token: "recovered", expire: 100 }));
    expect((await live.listEvents({ date: event.date })).ok).toBe(true);
    expect(h.tokenCount()).toBe(3);
    expect(h.authorizations).toEqual(["Bearer recovered"]);
  });

  it("clears a timed-out refresh and does not install its late response", async () => {
    vi.useFakeTimers();
    const h = harness();
    const live = await adapter({ ...h.input, timeoutMs: 50 });
    h.setTime(100_000);
    let late!: (response: Response) => void;
    h.setReply(() => new Promise((resolve) => { late = resolve; }));
    const results = Promise.all([live.createEvent(event), live.listEvents({ date: event.date })]);
    await vi.advanceTimersByTimeAsync(50);
    expect((await results).every((result) => !result.ok && result.code === "network_error")).toBe(true);
    expect(h.tokenCount()).toBe(2);
    expect(h.authorizations).toHaveLength(0);
    h.setReply(async () => json({ code: 0, tenant_access_token: "new", expire: 100 }));
    await live.listEvents({ date: event.date });
    late(json({ code: 0, tenant_access_token: "late", expire: 7200 }));
    await vi.advanceTimersByTimeAsync(0);
    await live.listEvents({ date: event.date });
    expect(h.authorizations).toEqual(["Bearer new", "Bearer new"]);
    expect(h.tokenCount()).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Feishu bounded HTTP requests", () => {
  it.each(["headers", "body"])("bounds authentication while waiting for %s", async (stage) => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      signal = init?.signal;
      if (stage === "headers") return new Promise<Response>(() => {});
      return { ok: true, json: () => new Promise(() => {}) } as Response;
    });
    const result = fetchTenantAccessToken({ ...config, fetch: fetchImpl, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toMatchObject({ ok: false, code: "network_error" });
    expect(signal?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["GET", "POST", "PATCH", "DELETE"] as const)("bounds %s body reading without retrying or claiming success", async (method) => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      signal = init?.signal;
      return { status: 200, json: () => new Promise(() => {}) } as Response;
    });
    const transport = createFeishuHttpTransport({ fetch: fetchImpl, timeoutMs: 50 });
    const pending = transport.request({ method, path: "/fake" }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(50);
    const result = await pending;
    expect(result).toBeInstanceOf(Error);
    if (!(result instanceof Error)) throw new Error("超时未报错");
    expect(result.message).toContain("超时");
    expect(result.message.includes("写入结果无法确认")).toBe(method !== "GET");
    expect(signal?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses one deadline across response headers and body", async () => {
    vi.useFakeTimers();
    const transport = createFeishuHttpTransport({ timeoutMs: 50, fetch: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { status: 200, json: () => new Promise(() => {}) } as Response;
    } });
    const pending = transport.request({ method: "POST", path: "/fake" }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toBeInstanceOf(Error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["POST", "PATCH", "DELETE"] as const)("keeps timeout uncertainty visible through the live adapter for %s", async (method) => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/tenant_access_token/internal")) return json({ code: 0, tenant_access_token: "token", expire: 100 });
      return new Promise<Response>(() => {});
    });
    const live = await adapter({ config, fetch: fetchImpl, timeoutMs: 50 });
    const pending = method === "POST" ? live.createEvent(event) : method === "PATCH"
      ? live.updateEvent({ eventId: "event-1", patch: { title: "修改" } }) : live.deleteEvent({ eventId: "event-1" });
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toMatchObject({ ok: false, code: "network_error", message: expect.stringContaining("写入结果无法确认") });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["GET", "DELETE"] as const)("does not treat malformed %s response JSON as a successful empty body", async (method) => {
    const transport = createFeishuHttpTransport({ fetch: async () => new Response("invalid-json") });
    await expect(transport.request({ method, path: "/fake" })).rejects.toThrow("响应正文无法解析");
  });

  it("preserves a successful deletion with an explicitly empty HTTP 204 response", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => String(url).includes("/tenant_access_token/internal")
      ? json({ code: 0, tenant_access_token: "token", expire: 100 }) : new Response(null, { status: 204 }));
    const live = await adapter({ config, fetch: fetchImpl });
    expect(await live.deleteEvent({ eventId: "event-1" })).toEqual({ ok: true, data: { eventId: "event-1" } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not replay a write after the server rejects a cached token", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => String(url).includes("/tenant_access_token/internal")
      ? json({ code: 0, tenant_access_token: "token", expire: 100 }) : json({ code: 99991663, msg: "token invalid" }));
    const live = await adapter({ config, fetch: fetchImpl });
    expect(await live.createEvent(event)).toMatchObject({ ok: false, code: "api_error" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("clears request timers after successful authentication and calendar reads", async () => {
    vi.useFakeTimers();
    const h = harness();
    const live = await adapter(h.input);
    await live.listEvents({ date: event.date });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the string-only auth contract and exposes expiry through the separate helper", async () => {
    const input = { ...config, now: () => 1234, fetch: async () => json({ code: 0, tenant_access_token: "token", expire: 100 }) };
    expect(await fetchTenantAccessToken(input)).toEqual({ ok: true, data: "token" });
    expect(await fetchTenantAccessTokenWithExpiry(input)).toEqual({ ok: true, data: { token: "token", expiresAt: 101234 } });
  });
});
