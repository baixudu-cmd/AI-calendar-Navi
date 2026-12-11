// 模型故障切换回归：只在确定服务端失败时换一次模型，合同和日历执行仍沿原链路。
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAICompatibleTransport, createModelDecisionClient, buildModelDecisionMessages } from "../src/decision/model/index.js";
import { handleCalendarAgentRequest } from "../src/agent-api/index.js";
import { createShortTermStateStore } from "../src/state/index.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";

// 构造模型文本回执，不执行外部请求。
function completion(content = "{}") {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
}

afterEach(() => vi.restoreAllMocks());

describe("bounded model fallback", () => {
  it.each([500, 502, 503, 504])("switches once after HTTP %s with the same messages and schema", async status => {
    const messages = [{ role: "user" as const, content: "检查日程" }];
    const log = vi.fn();
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1 ? new Response(new ReadableStream(), { status }) : completion("passed");
    });
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "private-key", fallbackModel: " backup ", fetch, requestOptions: { response_format: { type: "json_schema" } }, onFallback: log });
    expect(await transport({ model: "primary", messages })).toEqual({ content: "passed" });
    expect(bodies.map(body => body.model)).toEqual(["primary", "backup"]);
    expect(bodies[1]).toEqual({ ...bodies[0], model: "backup" });
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith({ event: "navi_model_fallback", httpStatus: status });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-key");
  });

  it.each([400, 401, 403, 404, 408, 429, 501])("does not switch on HTTP %s", async status => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("private-key", { status }));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "private-key", fallbackModel: "backup", fetch });
    await expect(transport({ model: "primary", messages: [] })).rejects.toMatchObject({ httpStatus: status });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([undefined, "", "primary"])("keeps default behavior for fallback %s", async fallbackModel => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 503 }));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel, fetch });
    await expect(transport({ model: "primary", messages: [] })).rejects.toMatchObject({ httpStatus: 503 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not switch when primary returns usable text", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => completion("passed"));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel: "backup", fetch });
    expect(await transport({ model: "primary", messages: [] })).toEqual({ content: "passed" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("stops after the backup also fails", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 503 }));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel: "backup", fetch });
    await expect(transport({ model: "primary", messages: [] })).rejects.toMatchObject({ httpStatus: 503 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["invalid JSON", "empty content"])("does not switch on %s", async reason => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => reason === "invalid JSON" ? new Response("private-key") : completion(""));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel: "backup", fetch });
    await expect(transport({ model: "primary", messages: [] })).rejects.toMatchObject({ kind: "invalid_response" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not switch or re-request when primary times out", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Promise<Response>(() => undefined));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel: "backup", timeoutMs: 5, fetch });
    await expect(transport({ model: "primary", messages: [] })).rejects.toMatchObject({ kind: "timeout" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps the two-request cap when a network retry reaches HTTP 503", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(new Response("", { status: 503 }));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel: "backup", fetch });
    await expect(transport({ model: "primary", messages: [] })).rejects.toMatchObject({ httpStatus: 503 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the fallback result when logging fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(completion("passed"));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel: "backup", fetch, onFallback: () => { throw new Error("private-key"); } });
    expect(await transport({ model: "primary", messages: [] })).toEqual({ content: "passed" });
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("private-key");
  });

  it.each(["20:30", "08:30"])("preserves time evidence checks before calendar write for %s", async startTime => {
    const content = JSON.stringify({ toolName: "calendar.create_event", arguments: { title: "范特西开战", date: "2026-10-15", startTime, startTimeEvidence: "晚上8:30" } });
    let calls = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => ++calls % 2 === 1 ? new Response("", { status: 503 }) : completion(content));
    const transport = createOpenAICompatibleTransport({ baseUrl: "https://example.test", apiKey: "key", fallbackModel: "backup", fetch });
    const createEvent = vi.fn<CalendarAdapter["createEvent"]>(async event => ({ ok: true, data: { id: "fake", title: event.title, start: `${event.date} ${event.startTime}` } }));
    const calendar: CalendarAdapter = { createEvent, listEvents: async () => ({ ok: true, data: [] }), updateEvent: async () => { throw new Error("禁止修改"); }, deleteEvent: async () => { throw new Error("禁止删除"); } };
    const result = await handleCalendarAgentRequest({ text: "周四晚上 8:30 范特西开战", now: "2026-10-12T12:45:00+08:00", timezone: "Asia/Shanghai", state: createShortTermStateStore(), calendar, decisionClient: createModelDecisionClient({ model: "primary", transport }) });
    expect(result.ok).toBe(startTime === "20:30");
    expect(createEvent).toHaveBeenCalledTimes(startTime === "20:30" ? 1 : 0);
  });

  it.each(["周四晚上打球", "明天下午见客户", "周六早上开会"])("keeps the same missing-time rule for %s", text => {
    const messages = buildModelDecisionMessages({ text, state: {}, now: "2026-10-12T12:45:00+08:00", timezone: "Asia/Shanghai" });
    expect(messages[0].content).toContain("未委托安排或找空档时");
    expect(messages[0].content).toContain("不把粗时段变成具体时刻");
    expect(messages[1].content).toContain(text);
  });
});
