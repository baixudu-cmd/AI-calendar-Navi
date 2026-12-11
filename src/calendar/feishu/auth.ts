// 飞书鉴权 helper：只负责获取 tenant access token，不记录或输出密钥。

import type { FeishuResult } from "./types.js";
import { withFeishuRequestTimeout } from "./http-transport.js";

export type FetchTenantAccessTokenInput = {
  appId?: string;
  appSecret?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  now?: () => number;
};

export type TenantAccessToken = {
  token: string;
  expiresAt?: number;
};

// 获取飞书 tenant access token；失败时返回脱敏错误。
export async function fetchTenantAccessToken(input: FetchTenantAccessTokenInput): Promise<FeishuResult<string>> {
  const result = await fetchTenantAccessTokenWithExpiry(input);
  return result.ok ? { ok: true, data: result.data.token } : result;
}

// 保留 API 返回的有效期；从请求发起时计时，避免网络耗时延长缓存寿命。
export async function fetchTenantAccessTokenWithExpiry(
  input: FetchTenantAccessTokenInput,
): Promise<FeishuResult<TenantAccessToken>> {
  if (!input.appId?.trim() || !input.appSecret?.trim()) {
    return { ok: false, code: "missing_config", message: "飞书应用配置不完整。" };
  }

  const fetchImpl = input.fetch ?? globalThis.fetch;
  const startedAt = (input.now ?? Date.now)();
  try {
    return await withFeishuRequestTimeout(input.timeoutMs, async (signal): Promise<FeishuResult<TenantAccessToken>> => {
      const response = await fetchImpl("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app_id: input.appId, app_secret: input.appSecret }),
        signal,
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return { ok: false, code: "invalid_response", message: "飞书 tenant token 返回格式不可解析。" };
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return { ok: false, code: "invalid_response", message: "飞书 tenant token 返回格式无效。" };
      }
      const tokenBody = body as Record<string, unknown>;
      if (!response.ok || tokenBody.code !== 0 || typeof tokenBody.tenant_access_token !== "string" || !tokenBody.tenant_access_token.trim()) {
        return { ok: false, code: "api_error", message: "飞书 tenant token 获取失败：API 未返回有效凭据。" };
      }
      const expiresAt = typeof tokenBody.expire === "number" && Number.isFinite(tokenBody.expire) && tokenBody.expire > 0
        ? startedAt + tokenBody.expire * 1000
        : undefined;
      return {
        ok: true,
        data: {
          token: tokenBody.tenant_access_token,
          ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
        },
      };
    });
  } catch {
    return { ok: false, code: "network_error", message: "飞书 tenant token 获取失败：网络请求失败或超时。" };
  }
}
