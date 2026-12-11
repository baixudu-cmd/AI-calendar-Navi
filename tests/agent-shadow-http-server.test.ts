// HTTP 入口回归：验证请求归一化、错误恢复和资源限制，不访问外部服务。
import { once } from "node:events";
import { request as httpRequest, type Server } from "node:http";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShadowHttpServer, type CreateShadowHttpServerInput, type ShadowHttpRoute } from "../src/agent-api/shadow-http-server.js";
import { ModelServiceError } from "../src/decision/model/service-error.js";

let server: Server | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (!server) return;
  server.close();
  server.closeAllConnections();
  await once(server, "close");
  server = undefined;
});

// 使用临时本地端口，每项测试可注入较小限制。
async function start(route: ShadowHttpRoute, options: Omit<CreateShadowHttpServerInput, "route"> = {}) {
  server = createShadowHttpServer({ route, ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing server address");
  return `http://127.0.0.1:${address.port}`;
}

// 分块发送并读取响应，允许测试不结束的上传和客户端中断。
function streamRequest(baseUrl: string, headers: Record<string, string> = {}) {
  const client = httpRequest(`${baseUrl}/calendar-agent/shadow`, { method: "POST", headers, agent: false });
  const result = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    client.on("error", reject);
    client.on("response", (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode || 0, body: JSON.parse(text) }); }
        catch (error) { reject(error); }
      });
    });
  });
  return { client, result };
}

// 显式控制业务完成，不给已开始的写入附加取消逻辑。
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

const routeSuccess = { ok: true, reply: "已完成", actionType: "list_events", requestId: "test" };

describe("shadow HTTP server", () => {
  it.each(["rate_limit", "timeout"] as const)("explains %s before execution without exposing provider details", async kind => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const baseUrl = await start(async () => { throw new ModelServiceError(kind, "private-provider-key-and-body"); });
    const response = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: '{"requestId":"model-test"}' });
    const result = await response.json();
    expect(result).toMatchObject({ ok: false, actionType: kind === "rate_limit" ? "model_rate_limited" : "model_unavailable", requestId: "model-test" });
    expect(result.reply).toContain("这条消息还没有执行");
    expect(JSON.stringify(result) + JSON.stringify(log.mock.calls)).not.toContain("private-provider-key-and-body");
  });

  it("rejects non-POST requests without invoking route", async () => {
    let calls = 0;
    const baseUrl = await start(async () => {
      calls += 1;
      return { ok: true, reply: "bad", actionType: "bad", requestId: "bad" };
    });

    const response = await fetch(`${baseUrl}/calendar-agent/shadow`);
    const body = await response.json();

    expect(response.status).toBe(405);
    expect(body).toEqual({ ok: false, error: "method_not_allowed" });
    expect(calls).toBe(0);
  });

  it("rejects unknown paths without invoking route", async () => {
    let calls = 0;
    const baseUrl = await start(async () => {
      calls += 1;
      return { ok: true, reply: "bad", actionType: "bad", requestId: "bad" };
    });

    const response = await fetch(`${baseUrl}/wrong`, { method: "POST", body: "{}" });
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body).toEqual({ ok: false, error: "not_found" });
    expect(calls).toBe(0);
  });

  it("rejects malformed JSON without invoking route", async () => {
    let calls = 0;
    const baseUrl = await start(async () => {
      calls += 1;
      return { ok: true, reply: "bad", actionType: "bad", requestId: "bad" };
    });

    const response = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{bad" });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ ok: false, error: "invalid_json" });
    expect(calls).toBe(0);
  });

  it("returns controlled route response without leaking secret", async () => {
    const baseUrl = await start(async (request) => ({
      ok: request.secret === "shadow-secret",
      reply: request.secret === "shadow-secret" ? "已创建：见张总" : "secret 校验失败。",
      actionType: request.secret === "shadow-secret" ? "create_event" : "rejected",
      requestId: request.requestId || "generated",
    }));

    const response = await fetch(`${baseUrl}/calendar-agent/shadow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "2026年5月9日下午3点见张总",
        messageId: "msg_1",
        requestId: "req_1",
        secret: "shadow-secret",
      }),
    });
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({
      ok: true,
      reply: "已创建：见张总",
      actionType: "create_event",
      requestId: "req_1",
    });
    expect(text).not.toContain("shadow-secret");
  });

  it("normalizes optional media fields and drops unapproved media data", async () => {
    let captured: unknown;
    const baseUrl = await start(async (request) => {
      captured = request;
      return {
        ok: true,
        reply: "已收到图片。",
        actionType: "image_capture_dry_run",
        requestId: request.requestId || "generated",
      };
    });

    const response = await fetch(`${baseUrl}/calendar-agent/shadow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "",
        messageId: "msg_media",
        requestId: "req_media",
        secret: "shadow-secret",
        media: {
          path: "/tmp/openclaw-weixin/inbound/image.png",
          type: "image/png",
          fullUrl: "must-not-pass",
          bytes: "must-not-pass",
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(captured).toEqual({
      text: "",
      messageId: "msg_media",
      requestId: "req_media",
      secret: "shadow-secret",
      media: { path: "/tmp/openclaw-weixin/inbound/image.png", type: "image/png" },
      signal: expect.any(AbortSignal),
    });
  });

  it("passes wrong secret to controlled route and still redacts response", async () => {
    const baseUrl = await start(async (request) => ({
      ok: false,
      reply: request.secret === "shadow-secret" ? "ok" : "secret 校验失败。",
      actionType: "rejected",
      requestId: request.requestId || "generated",
    }));

    const response = await fetch(`${baseUrl}/calendar-agent/shadow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x", requestId: "req_bad", secret: "bad-secret" }),
    });
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({
      ok: false,
      reply: "secret 校验失败。",
      actionType: "rejected",
      requestId: "req_bad",
    });
    expect(text).not.toContain("bad-secret");
  });

  it("keeps server alive when route throws", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let calls = 0;
    const baseUrl = await start(async (request) => {
      calls += 1;
      if (calls === 1) throw new Error(`transport failed ${request.secret}`);
      return { ok: true, reply: "恢复了。", actionType: "list_events", requestId: request.requestId || "generated" };
    });

    const failed = await fetch(`${baseUrl}/calendar-agent/shadow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "查一下明天日程", requestId: "req_throw", secret: "shadow-secret" }),
    });
    const failedText = await failed.text();

    expect(failed.status).toBe(200);
    expect(JSON.parse(failedText)).toEqual({
      ok: false,
      reply: "这次请求的结果暂时无法确认，请先查询日程，避免重复提交。",
      actionType: "route_error",
      requestId: "req_throw",
    });
    expect(failedText).not.toContain("shadow-secret");
    expect(errorLog).toHaveBeenCalledWith("Shadow HTTP route failed");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("shadow-secret");

    const recovered = await fetch(`${baseUrl}/calendar-agent/shadow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "查一下明天日程", requestId: "req_recovered", secret: "shadow-secret" }),
    });

    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({
      ok: true,
      reply: "恢复了。",
      actionType: "list_events",
      requestId: "req_recovered",
    });
  });

  it("rejects declared oversized bodies before waiting for their bytes", async () => {
    const route = vi.fn(async () => routeSuccess);
    const baseUrl = await start(route, { maxBodyBytes: 8 });
    const { client, result } = streamRequest(baseUrl, { "content-length": "9" });
    client.flushHeaders();
    expect(await result).toEqual({ status: 413, body: { ok: false, error: "body_too_large" } });
    expect(route).not.toHaveBeenCalled();
  });

  it("counts actual chunked bytes and releases admission after rejection", async () => {
    const route = vi.fn(async () => routeSuccess);
    const baseUrl = await start(route, { maxBodyBytes: 8, maxConcurrentRequests: 1 });
    const { client, result } = streamRequest(baseUrl);
    client.write("1234");
    client.write("56789");
    expect(await result).toEqual({ status: 413, body: { ok: false, error: "body_too_large" } });
    expect(route).not.toHaveBeenCalled();
    const recovered = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(recovered.status).toBe(200);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("accepts the exact UTF-8 byte limit", async () => {
    const route = vi.fn(async () => routeSuccess);
    const body = JSON.stringify({ text: "中文" });
    const baseUrl = await start(route, { maxBodyBytes: Buffer.byteLength(body) });
    expect((await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body })).status).toBe(200);
    expect((await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: `${body} ` })).status).toBe(413);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("times out a continuously trickling body and recovers", async () => {
    const route = vi.fn(async () => routeSuccess);
    const baseUrl = await start(route, { bodyTimeoutMs: 80, maxConcurrentRequests: 1 });
    const { client, result } = streamRequest(baseUrl);
    client.write("{");
    const trickle = setInterval(() => client.write(" "), 10);
    try {
      expect(await result).toEqual({ status: 408, body: { ok: false, error: "body_timeout" } });
    } finally {
      clearInterval(trickle);
      client.destroy();
    }
    expect(route).not.toHaveBeenCalled();
    const recovered = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(recovered.status).toBe(200);
  });

  it("releases admission when upload is aborted without an unhandled error", async () => {
    const route = vi.fn(async () => routeSuccess);
    const baseUrl = await start(route, { maxConcurrentRequests: 1 });
    const admitted = once(server!, "request");
    const { client, result } = streamRequest(baseUrl);
    void result.catch(() => undefined);
    client.write("{");
    const [incoming] = await admitted;
    const closed = once(incoming, "close").catch(() => undefined);
    client.destroy();
    await closed;
    const recovered = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(recovered.status).toBe(200);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("bounds concurrent body readers before invoking any route", async () => {
    const route = vi.fn(async () => routeSuccess);
    const baseUrl = await start(route, { maxConcurrentRequests: 1 });
    const admitted = once(server!, "request");
    const first = streamRequest(baseUrl);
    first.client.write("{");
    await admitted;
    const overflow = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(overflow.status).toBe(503);
    expect(await overflow.json()).toEqual({ ok: false, error: "server_busy" });
    expect(route).not.toHaveBeenCalled();
    first.client.end("}");
    expect((await first.result).status).toBe(200);
  });

  it("does not time out business execution after body reading finishes", async () => {
    const started = gate();
    const finish = gate();
    const route = vi.fn(async () => { started.release(); await finish.promise; return routeSuccess; });
    const baseUrl = await start(route, { bodyTimeoutMs: 20, maxConcurrentRequests: 1 });
    const first = fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    await started.promise;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const overflow = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(overflow.status).toBe(503);
    finish.release();
    expect(await (await first).json()).toEqual(routeSuccess);
    const recovered = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(recovered.status).toBe(200);
  });

  it("keeps disconnected business requests counted until their real completion", async () => {
    const started = gate();
    const finish = gate();
    const route = vi.fn(async () => { started.release(); await finish.promise; return routeSuccess; });
    const baseUrl = await start(route, { maxConcurrentRequests: 1 });
    const first = streamRequest(baseUrl);
    void first.result.catch(() => undefined);
    first.client.end("{}");
    await started.promise;
    first.client.destroy();
    const overflow = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(overflow.status).toBe(503);
    expect(route).toHaveBeenCalledTimes(1);
    finish.release();
    const recovered = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(recovered.status).toBe(200);
    expect(route).toHaveBeenCalledTimes(2);
  });

  it("returns queue overflow as a non-success HTTP response", async () => {
    const baseUrl = await start(async () => ({ ...routeSuccess, ok: false, actionType: "queue_full", reply: "请求队列已满" }));
    const response = await fetch(`${baseUrl}/calendar-agent/shadow`, { method: "POST", body: "{}" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, actionType: "queue_full" });
  });

  it("limits slow headers and configures a finite connection cap", async () => {
    const route = vi.fn(async () => routeSuccess);
    const baseUrl = await start(route, { headersTimeoutMs: 40, maxConnections: 3 });
    expect(server!.maxConnections).toBe(3);
    const socket = connect(Number(new URL(baseUrl).port), "127.0.0.1");
    socket.setEncoding("utf8");
    let response = "";
    socket.on("data", (chunk) => { response += chunk; });
    const closed = once(socket, "close");
    await once(socket, "connect");
    socket.write("POST /calendar-agent/shadow HTTP/1.1\r\nHost: localhost\r\n");
    await closed;
    expect(response).toContain("408");
    expect(route).not.toHaveBeenCalled();
  });

  it("rejects invalid resource limit configuration", () => {
    for (const value of [0, -1, NaN, Infinity, 0.5]) {
      for (const key of ["maxBodyBytes", "bodyTimeoutMs", "headersTimeoutMs", "maxConcurrentRequests", "maxConnections"] as const) {
        expect(() => createShadowHttpServer({ route: async () => routeSuccess, [key]: value })).toThrow(RangeError);
      }
    }
  });
});
