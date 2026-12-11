// OpenAI-compatible transport 测试：验证请求格式、地址处理和安全错误。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenAICompatibleTransport } from "../src/decision/model/index.js";

describe("openai compatible model transport", () => {
  it("posts chat completion request and returns message content", async () => {
    const calls: unknown[] = [];
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1",
      apiKey: "secret-api-key",
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "{\"action\":\"list_events\",\"date\":\"2026-05-09\"}" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const result = await transport({ model: "mimo-v2.5-pro", messages: [{ role: "user", content: "hello" }] });

    expect(result.content).toContain("list_events");
    expect(calls[0]).toMatchObject({
      url: "https://example.test/v1/chat/completions",
      init: {
        method: "POST",
        headers: {
          authorization: "Bearer secret-api-key",
          "content-type": "application/json",
        },
      },
    });
    expect(JSON.parse(String((calls[0] as { init: RequestInit }).init.body))).toMatchObject({
      model: "mimo-v2.5-pro",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0,
    });
  });

  it("trims trailing slash from base url", async () => {
    let requestedUrl = "";
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1/",
      apiKey: "secret-api-key",
      fetch: async (url) => {
        requestedUrl = String(url);
        return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
      },
    });

    await transport({ model: "mimo-v2.5-pro", messages: [] });

    expect(requestedUrl).toBe("https://example.test/v1/chat/completions");
  });

  it("can include optional structured output request parameters", async () => {
    const calls: unknown[] = [];
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1",
      apiKey: "secret-api-key",
      requestOptions: {
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "calendar_tool_call",
            schema: {
              type: "object",
              required: ["toolName", "arguments"],
              properties: {
                toolName: { type: "string" },
                arguments: { type: "object" },
              },
            },
          },
        },
      },
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    toolName: "calendar.list_events",
                    arguments: { date: "2026-05-09" },
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await transport({ model: "mimo-v2.5-pro", messages: [{ role: "user", content: "hello" }] });

    expect(JSON.parse(String((calls[0] as { init: RequestInit }).init.body))).toMatchObject({
      model: "mimo-v2.5-pro",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "calendar_tool_call",
        },
      },
    });
  });

  it("does not let request options override core chat completion fields", async () => {
    const calls: unknown[] = [];
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1",
      apiKey: "secret-api-key",
      requestOptions: {
        model: "wrong-model",
        messages: [{ role: "user", content: "wrong" }],
        temperature: 1,
        response_format: { type: "json_object" },
      },
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
      },
    });

    await transport({ model: "mimo-v2.5-pro", messages: [{ role: "user", content: "hello" }] });

    expect(JSON.parse(String((calls[0] as { init: RequestInit }).init.body))).toMatchObject({
      model: "mimo-v2.5-pro",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0,
      response_format: { type: "json_object" },
    });
  });

  it("throws safe error without leaking api key when provider fails", async () => {
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1",
      apiKey: "secret-api-key",
      fetch: async () => new Response(JSON.stringify({ error: { message: "bad secret-api-key" } }), { status: 401 }),
    });

    await expect(transport({ model: "mimo-v2.5-pro", messages: [] })).rejects.toThrow("模型服务返回 401");
    await expect(transport({ model: "mimo-v2.5-pro", messages: [] })).rejects.not.toThrow("secret-api-key");
  });

  it("throws safe error without leaking api key when network throws", async () => {
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1",
      apiKey: "secret-api-key",
      fetch: async () => {
        throw new Error("network failed with secret-api-key");
      },
    });

    await expect(transport({ model: "mimo-v2.5-pro", messages: [] })).rejects.toThrow("模型服务调用失败");
    await expect(transport({ model: "mimo-v2.5-pro", messages: [] })).rejects.not.toThrow("secret-api-key");
  });

  it("retries once when the provider transport throws", async () => {
    let calls = 0;
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1",
      apiKey: "secret-api-key",
      fetch: async () => {
        calls += 1;
        if (calls === 1) throw new Error("curl: (52) Empty reply from server");
        return new Response(JSON.stringify({ choices: [{ message: { content: "{\"toolName\":\"calendar.list_events\",\"arguments\":{\"date\":\"2026-05-09\"}}" } }] }), {
          status: 200,
        });
      },
    });

    const result = await transport({ model: "mimo-v2.5-pro", messages: [] });

    expect(calls).toBe(2);
    expect(result.content).toContain("calendar.list_events");
  });

  it("aborts slow provider requests at the configured timeout", async () => {
    let signal: AbortSignal | undefined;
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1",
      apiKey: "secret-api-key",
      timeoutMs: 5,
      fetch: async (_url, init) => {
        signal = init?.signal ?? undefined;
        return new Promise(() => {});
      },
    });

    await expect(transport({ model: "mimo-v2.5-pro", messages: [] })).rejects.toThrow("模型服务调用超时");
    expect(signal?.aborted).toBe(true);
  });
});

describe("model transport timeout boundaries", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([false, true])("bounds headers and body with one deadline (body observes abort: %s)", async (observesAbort) => {
    let signal: AbortSignal | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      signal = init?.signal ?? undefined;
      await new Promise((resolve) => setTimeout(resolve, 80));
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"choices":['));
          if (observesAbort) {
            signal?.addEventListener("abort", () => controller.error(new Error("secret-api-key")), { once: true });
          }
        },
      }));
    });
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1", apiKey: "secret-api-key", timeoutMs: 100, fetch,
    });
    const rejected = vi.fn();
    void transport({ model: "test", messages: [] }).catch(rejected);

    await vi.advanceTimersByTimeAsync(99);
    expect(rejected).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(rejected).toHaveBeenCalledOnce();
    expect(rejected.mock.calls[0][0].message).toBe("模型服务调用超时，请检查 provider 响应速度。");
    expect(signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["headers", "body"])("defaults to a finite 30-second timeout for stalled %s", async (phase) => {
    let signal: AbortSignal | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      signal = init?.signal ?? undefined;
      if (phase === "headers") return new Promise<Response>(() => {});
      return new Response(new ReadableStream());
    });
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1", apiKey: "secret-api-key", fetch,
    });
    const rejected = vi.fn();
    void transport({ model: "test", messages: [] }).catch(rejected);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(rejected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(rejected).toHaveBeenCalledOnce();
    expect(rejected.mock.calls[0][0].message).toContain("模型服务调用超时");
    expect(signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, NaN, Infinity, 2_147_483_648, 1.5, "100", null])("rejects invalid explicit timeout %s before fetching", (timeoutMs) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(() => createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1", apiKey: "secret-api-key", timeoutMs: timeoutMs as number, fetch,
    })).toThrow("timeoutMs");
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([401, 429, 500])("does not retry HTTP %s or wait for its body", async (status) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream(), { status }));
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1", apiKey: "secret-api-key", timeoutMs: 100, fetch,
    });

    await expect(transport({ model: "test", messages: [] })).rejects.toThrow(`模型服务返回 ${status}`);
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["invalid JSON", "body read error", "empty content"])("does not retry %s", async (failure) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (failure === "body read error") {
        return new Response(new ReadableStream({
          start(controller) { controller.error(new Error("secret-api-key")); },
        }));
      }
      return new Response(failure === "invalid JSON" ? "secret-api-key" : '{"choices":[]}');
    });
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1", apiKey: "secret-api-key", timeoutMs: 100, fetch,
    });

    await expect(transport({ model: "test", messages: [] })).rejects.toThrow(
      failure === "empty content" ? "模型服务没有返回可用文本。" : "模型服务返回格式不可解析。",
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline after the body succeeds and preserves the network retry", async () => {
    const signals: AbortSignal[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      signals.push(init!.signal!);
      if (signals.length === 1) throw new Error("network failed with secret-api-key");
      return new Response(new ReadableStream({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"ok"}}]}'));
            controller.close();
          }, 50);
        },
      }));
    });
    const transport = createOpenAICompatibleTransport({
      baseUrl: "https://example.test/v1", apiKey: "secret-api-key", timeoutMs: 100, fetch,
    });
    const result = transport({ model: "test", messages: [] });
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toEqual({ content: "ok" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
  });
});
