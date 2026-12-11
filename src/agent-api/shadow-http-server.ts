// OpenClaw shadow HTTP server：只暴露本机最小 POST 入口，不绑定微信 SDK。

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { CalendarAgentResponse } from "./index.js";
import type { ControlledShadowRouteRequest } from "./controlled-shadow-route.js";
import { ModelServiceError } from "../decision/model/service-error.js";

export type ShadowHttpRoute = (request: ControlledShadowRouteRequest) => Promise<CalendarAgentResponse>;

export type CreateShadowHttpServerInput = {
  route: ShadowHttpRoute;
  path?: string;
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
  headersTimeoutMs?: number;
  maxConcurrentRequests?: number;
  maxConnections?: number;
};

export type StartShadowHttpServerInput = CreateShadowHttpServerInput & {
  host?: string;
  port?: number;
};

// 创建本机 shadow HTTP server，默认只接受 POST /calendar-agent/shadow。
export function createShadowHttpServer(input: CreateShadowHttpServerInput): Server {
  const routePath = input.path || "/calendar-agent/shadow";
  const maxBodyBytes = readPositiveLimit(input.maxBodyBytes, 64 * 1024);
  const bodyTimeoutMs = readPositiveLimit(input.bodyTimeoutMs, 15_000);
  const headersTimeoutMs = readPositiveLimit(input.headersTimeoutMs, 10_000);
  const maxConcurrentRequests = readPositiveLimit(input.maxConcurrentRequests, 32);
  const maxConnections = readPositiveLimit(input.maxConnections, 64);
  let activeRequests = 0;

  const server = createServer({
    headersTimeout: headersTimeoutMs,
    requestTimeout: Math.max(headersTimeoutMs, bodyTimeoutMs),
    connectionsCheckingInterval: Math.min(headersTimeoutMs, bodyTimeoutMs, 1000),
  }, async (request, response) => {
    if (request.url?.split("?")[0] !== routePath) {
      rejectHttpRequest(request, response, 404, "not_found");
      return;
    }

    if (request.method !== "POST") {
      rejectHttpRequest(request, response, 405, "method_not_allowed");
      return;
    }

    if (activeRequests >= maxConcurrentRequests) {
      rejectHttpRequest(request, response, 503, "server_busy");
      return;
    }
    activeRequests += 1;
    try {
      const parsed = await readJsonBody(request, maxBodyBytes, bodyTimeoutMs);
      if (!parsed.ok) {
        rejectHttpRequest(request, response, parsed.status, parsed.error);
        return;
      }
      try {
        const controller = new AbortController();
        // 请求体读完不代表断线，只有未完成响应的连接关闭才取消排队资格。
        response.once("close", () => { if (!response.writableFinished) controller.abort(); });
        const routeResponse = await input.route({ ...normalizeRequest(parsed.data), signal: controller.signal });
        writeJson(response, routeResponse.actionType === "queue_full" ? 503 : 200, routeResponse);
      } catch (error) {
        const modelError = error instanceof ModelServiceError;
        console.error(modelError ? `Shadow HTTP model failed: ${error.kind}${error.httpStatus ? ` (HTTP ${error.httpStatus})` : ""}` : "Shadow HTTP route failed");
        writeJson(response, 200, {
          ok: false,
          reply: modelError
            ? error.kind === "rate_limit"
              ? "模型暂时限流，这条消息还没有执行，请稍后再试。"
              : "模型暂时没有返回可用结果，这条消息还没有执行，请稍后再试。"
            : "这次请求的结果暂时无法确认，请先查询日程，避免重复提交。",
          actionType: modelError ? error.kind === "rate_limit" ? "model_rate_limited" : "model_unavailable" : "route_error",
          requestId: readRequestId(parsed.data),
        });
      }
    } finally {
      // 客户端断开也必须等路由结束才释放名额，不能放行并行写入。
      activeRequests -= 1;
    }
  });
  server.maxConnections = maxConnections;
  return server;
}

// 启动 shadow HTTP server，默认绑定 127.0.0.1，避免直接暴露到局域网。
export async function startShadowHttpServer(input: StartShadowHttpServerInput): Promise<Server> {
  const server = createShadowHttpServer(input);
  const host = input.host || "127.0.0.1";
  const port = input.port || 37891;
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  return server;
}

type BodyResult = { ok: true; data: unknown } | { ok: false; status: number; error: string };

// 同时约束实际字节数和总读取时间，分块传输和持续滴流也不能绕过限制。
function readJsonBody(request: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<BodyResult> {
  if (Number(request.headers["content-length"]) > maxBytes) {
    return Promise.resolve({ ok: false, status: 413, error: "body_too_large" });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const timer = setTimeout(() => finish({ ok: false, status: 408, error: "body_timeout" }), timeoutMs);
    timer.unref();

    // 每个出口都解除监听并释放缓存；拒绝后由响应层关闭连接。
    function finish(result: BodyResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onError);
      request.off("close", onError);
      chunks.length = 0;
      request.pause();
      resolve(result);
    }

    // 达到上限立即拒绝，不把超限分块加入缓存。
    function onData(chunk: Buffer | string): void {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) finish({ ok: false, status: 413, error: "body_too_large" });
      else chunks.push(buffer);
    }

    // 空请求仍兼容原来的空对象行为。
    function onEnd(): void {
      try {
        finish({ ok: true, data: JSON.parse(Buffer.concat(chunks, bytes).toString("utf8") || "{}") });
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json" });
      }
    }

    // 请求中断只作为入口失败，不调用业务路由。
    function onError(): void {
      finish({ ok: false, status: 400, error: "request_aborted" });
    }

    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onError);
    request.once("close", onError);
    if (request.destroyed) onError();
  });
}

// 配置错误不能悄悄解除限制。
function readPositiveLimit(value: number | undefined, fallback: number): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("HTTP resource limits must be positive integers");
  return limit;
}

// 返回明确拒绝原因后关闭未读完的请求，避免继续接收剩余请求体。
function rejectHttpRequest(request: IncomingMessage, response: ServerResponse, status: number, error: string): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", connection: "close" });
  response.end(JSON.stringify({ ok: false, error }), () => request.destroy());
}

// 只保留路由允许接收的字段。
function normalizeRequest(value: unknown): ControlledShadowRouteRequest {
  const record = isRecord(value) ? value : {};
  const media = normalizeMedia(record.media);
  return {
    text: readString(record.text),
    secret: readString(record.secret),
    ...(readString(record.requestId) ? { requestId: readString(record.requestId) } : {}),
    ...(readString(record.messageId) ? { messageId: readString(record.messageId) } : {}),
    ...(media ? { media } : {}),
  };
}

// 客户端可能已断开，但业务仍按真实结果完成。
function writeJson(response: ServerResponse, status: number, body: unknown) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

// 仅接受普通对象形状。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 非字符串不参与入口元信息。
function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// 失败回复保留调用方的请求编号。
function readRequestId(value: unknown): string {
  const record = isRecord(value) ? value : {};
  return readString(record.requestId) || `shadow_${Date.now()}`;
}

// 图片只允许传路径和类型。
function normalizeMedia(value: unknown): ControlledShadowRouteRequest["media"] | undefined {
  if (!isRecord(value)) return undefined;
  const mediaPath = readString(value.path);
  const mediaType = readString(value.type);
  if (!mediaPath || !mediaType) return undefined;
  return { path: mediaPath, type: mediaType };
}
