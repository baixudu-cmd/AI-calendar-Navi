// 飞书真实日历组装层：实例内缓存 token，并在到期前按需共享一次刷新请求。

import type { DeterministicCalendarAdapter } from "../../calendar-api/index.js";
import { fetchTenantAccessTokenWithExpiry } from "./auth.js";
import { createFeishuCalendarClient } from "./client.js";
import { createFeishuHttpTransport } from "./http-transport.js";
import type { FeishuCalendarConfig, FeishuResult } from "./types.js";

export type CreateLiveFeishuCalendarAdapterInput = {
  config: FeishuCalendarConfig;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  now?: () => number;
};

// 创建真实飞书日历 adapter；调用方仍必须先通过 live config gate。
export async function createLiveFeishuCalendarAdapter(
  input: CreateLiveFeishuCalendarAdapterInput,
): Promise<FeishuResult<DeterministicCalendarAdapter>> {
  const getToken = createTokenProvider(input);
  const token = await getToken();
  if (!token.ok) return token;

  const transport = createFeishuHttpTransport({ fetch: input.fetch, timeoutMs: input.timeoutMs });

  // 每个操作固定一次鉴权结果；刷新失败不退回旧 token，也不重新执行写入。
  async function withFreshClient<T>(
    operation: (client: DeterministicCalendarAdapter) => Promise<FeishuResult<T>>,
  ): Promise<FeishuResult<T>> {
    const token = await getToken();
    if (!token.ok) return token;
    return operation(createFeishuCalendarClient({
      config: input.config,
      tenantAccessToken: token.data,
      transport,
    }));
  }

  return { ok: true, data: {
    createEvent: (event) => withFreshClient((client) => client.createEvent(event)),
    listEvents: (listInput) => withFreshClient((client) => client.listEvents(listInput)),
    updateEvent: (updateInput) => withFreshClient((client) => client.updateEvent(updateInput)),
    deleteEvent: (deleteInput) => withFreshClient((client) => client.deleteEvent(deleteInput)),
  } };
}

// 每个实例只保留一份凭据和一个刷新 Promise；缺少有效期时不缓存。
function createTokenProvider(input: CreateLiveFeishuCalendarAdapterInput): () => Promise<FeishuResult<string>> {
  const now = input.now ?? Date.now;
  let cached: { token: string; refreshAt: number } | undefined;
  let inFlight: Promise<FeishuResult<string>> | undefined;

  // 刷新仅由当前调用触发，不启动常驻定时器，不保存历史 token。
  async function refresh(): Promise<FeishuResult<string>> {
    cached = undefined;
    const result = await fetchTenantAccessTokenWithExpiry({
      appId: input.config.appId,
      appSecret: input.config.appSecret,
      fetch: input.fetch,
      timeoutMs: input.timeoutMs,
      now,
    });
    if (!result.ok) return result;
    const { token, expiresAt } = result.data;
    if (expiresAt !== undefined) {
      const remaining = expiresAt - now();
      if (remaining <= 0) {
        return { ok: false, code: "api_error", message: "飞书 tenant token 到达时已过期，请稍后重试。" };
      }
      cached = { token, refreshAt: expiresAt - Math.min(60_000, remaining * 0.1) };
    }
    return { ok: true, data: token };
  }

  return () => {
    if (cached && now() < cached.refreshAt) return Promise.resolve({ ok: true, data: cached.token });
    if (!inFlight) inFlight = refresh().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}
