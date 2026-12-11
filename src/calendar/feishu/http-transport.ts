// 飞书 HTTP transport：把项目内部请求对象转成真实 OpenAPI 请求。

import type { FeishuTransport, FeishuTransportRequest, FeishuTransportResponse } from "./types.js";

export type CreateFeishuHttpTransportInput = {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;

// 为鉴权和日历请求共用截止时间，正文读取也计时；替身忽略取消时仍能及时返回。
export async function withFeishuRequestTimeout<T>(
  timeoutMs: number | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const duration = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 2_147_483_647) {
    throw new Error("飞书请求超时配置必须是有效的正数毫秒数。");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("飞书请求超时。"));
      controller.abort();
    }, duration);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// 创建真实飞书 OpenAPI transport。
export function createFeishuHttpTransport(input: CreateFeishuHttpTransportInput = {}): FeishuTransport {
  const baseUrl = (input.baseUrl || "https://open.feishu.cn").replace(/\/+$/, "");
  const fetchImpl = input.fetch ?? globalThis.fetch;

  return {
    async request(request: FeishuTransportRequest): Promise<FeishuTransportResponse> {
      const url = buildUrl(baseUrl, request);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (request.tenantAccessToken) headers.authorization = `Bearer ${request.tenantAccessToken}`;

      try {
        return await withFeishuRequestTimeout(input.timeoutMs, async (signal) => {
          const response = await fetchImpl(url, {
            method: request.method,
            headers,
            signal,
            ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          });
          const body: unknown = response.status === 204 ? {} : await response.json();
          return { status: response.status, body };
        });
      } catch {
        const uncertainty = request.method === "GET" ? "" : "写入结果无法确认，请先核查日历，勿直接重复提交。";
        throw new Error(`飞书请求超时、网络中断或响应正文无法解析。${uncertainty}`);
      }
    },
  };
}

// 拼接路径和查询参数。
function buildUrl(baseUrl: string, request: FeishuTransportRequest): string {
  const url = new URL(request.path, baseUrl);
  for (const [key, value] of Object.entries(request.query || {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}
