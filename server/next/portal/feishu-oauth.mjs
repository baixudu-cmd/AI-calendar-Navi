// 飞书个人授权帮助层只构造官方授权地址与交换令牌，门户宿主负责会话、state和私有凭据保存。
import { createHttp } from '../../calendar-connectors/http.mjs';

export const FEISHU_CALENDAR_SCOPES = Object.freeze([
  'offline_access',
  'calendar:calendar:read',
  'calendar:calendar.event:read',
  'calendar:calendar.event:create',
  'calendar:calendar.event:update',
  'calendar:calendar.event:delete',
]);
export const FEISHU_OAUTH_ENDPOINTS = Object.freeze({
  authorize: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
  v3: 'https://accounts.feishu.cn/oauth/v3/token',
  v2: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
});
const ALLOWED_SCOPES = new Set([...FEISHU_CALENDAR_SCOPES, 'calendar:calendar', 'calendar:calendar:readonly']);

// 公开错误只保留固定分类与提示，不携带令牌、授权码或供应商正文。
export class FeishuOAuthError extends Error {
  constructor(code, message) { super(message); this.name = 'FeishuOAuthError'; this.code = code; }
}

// 请求只能包含协议明确支持的普通字段。
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw new FeishuOAuthError('INVALID_FEISHU_REQUEST', '飞书授权参数无效，请重新连接。');
}

// 配置字符串和秘密不允许控制字符，也不在错误里显示原值。
function text(value, maximum = 16384) { return typeof value === 'string' && value.length > 0 && value.length <= maximum && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value); }

// 普通部署使用HTTPS回调；只有本机调试可以使用回环HTTP。
function callback(value) {
  if (!text(value, 2048)) throw new FeishuOAuthError('INVALID_FEISHU_CONFIG', '飞书授权配置无效。');
  let url;
  try { url = new URL(value); } catch { throw new FeishuOAuthError('INVALID_FEISHU_CONFIG', '飞书授权配置无效。'); }
  if (url.username || url.password || url.hash || !url.hostname || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new FeishuOAuthError('INVALID_FEISHU_CONFIG', '飞书授权配置无效。');
  return url.href;
}

// 旧的日历总权限只作为显式兼容，默认请求分别列明的日历与日程权限。
function contains(scopes, required) {
  if (scopes.has(required)) return true;
  if (required.startsWith('calendar:') && scopes.has('calendar:calendar')) return true;
  return ['calendar:calendar:read', 'calendar:calendar.event:read'].includes(required) && scopes.has('calendar:calendar:readonly');
}

// 只有读写、删除和持续访问权限都齐全，才可将此账户接入双向复制。
function sufficient(scopes) { return FEISHU_CALENDAR_SCOPES.every(scope => contains(scopes, scope)); }

// 宿主只能请求本产品使用的日历权限，不顺便申请消息或通讯录权限。
function requestedScopes(value) {
  if (!Array.isArray(value) || !value.length || value.length > 8 || new Set(value).size !== value.length || value.some(scope => !ALLOWED_SCOPES.has(scope)) || !sufficient(new Set(value))) throw new FeishuOAuthError('INVALID_FEISHU_CONFIG', '飞书日历授权配置不完整。');
  return [...value];
}

// 实际权限以供应商返回值为准，申请过不等于用户已经授予。
function actualScopes(value) {
  if (!text(value, 32768)) throw new FeishuOAuthError('FEISHU_SCOPE_REQUIRED', '飞书授权还缺少日历权限，请重新授权。');
  const values = value.split(' ');
  if (values.length > 200 || values.some(scope => !/^[A-Za-z0-9_.:-]{1,160}$/.test(scope)) || !sufficient(new Set(values))) throw new FeishuOAuthError('FEISHU_SCOPE_REQUIRED', '飞书授权还缺少日历权限，请重新授权。');
  return [...new Set(values)].join(' ');
}

// 有效期只采用供应商实际值，不能为缺失字段猜一个固定时长。
function expires(seconds, now) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(seconds * 1000 + now)) throw new FeishuOAuthError('FEISHU_INVALID_TOKEN_RESPONSE', '飞书没有返回有效的授权期限，请重新连接。');
  return now + seconds * 1000;
}

// 已知失败映射到可供页面展示的固定说明，调用方不能据此重试一次性授权码。
function upstreamError(code) {
  if ([20003, 20004, 20065].includes(code)) return new FeishuOAuthError('FEISHU_CODE_EXPIRED', '这次飞书授权已过期或使用，请重新连接。');
  if ([20027, 20067, 20068, 99991672, 99991679].includes(code)) return new FeishuOAuthError('FEISHU_SCOPE_REQUIRED', '飞书授权还缺少日历权限，请重新授权。');
  if (code === 20049) return new FeishuOAuthError('FEISHU_PKCE_FAILED', '飞书授权核验没有通过，请重新连接。');
  if ([20002, 20024, 20070, 20071].includes(code)) return new FeishuOAuthError('FEISHU_APP_CONFIGURATION', '飞书接入配置需要检查，请稍后再试。');
  if ([20009, 20010, 20048, 20069].includes(code)) return new FeishuOAuthError('FEISHU_APP_UNAVAILABLE', '当前飞书账号暂时无法使用这个应用，请检查应用可用范围。');
  return new FeishuOAuthError('FEISHU_AUTHORIZATION_FAILED', '飞书授权没有完成，请重新连接。');
}

// 新授权默认使用v3，显式v2仅兼容既有宿主；服务不会在失败后换端点重试。
export function createFeishuOAuth({ clientId, clientSecret, redirectUri, scopes = FEISHU_CALENDAR_SCOPES, version = 'v3', http = createHttp(), clock = Date.now } = {}) {
  if (!text(clientId, 160) || !/^[A-Za-z0-9_-]+$/.test(clientId) || !text(clientSecret, 8192) || !['v2', 'v3'].includes(version) || typeof http !== 'function' || typeof clock !== 'function') throw new FeishuOAuthError('INVALID_FEISHU_CONFIG', '飞书授权配置无效。');
  const redirect = callback(redirectUri), requested = requestedScopes(scopes);

  // state和PKCE只来自门户服务器，授权地址不包含应用密钥。
  function authorizationUrl(input) {
    fields(input, ['state', 'codeChallenge']);
    if (typeof input.state !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(input.state) || input.codeChallenge !== undefined && (typeof input.codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge))) throw new FeishuOAuthError('INVALID_FEISHU_REQUEST', '飞书授权参数无效，请重新连接。');
    const url = new URL(FEISHU_OAUTH_ENDPOINTS.authorize);
    for (const [key, value] of Object.entries({ client_id: clientId, response_type: 'code', redirect_uri: redirect, scope: requested.join(' '), prompt: 'consent', state: input.state, ...(input.codeChallenge ? { code_challenge: input.codeChallenge, code_challenge_method: 'S256' } : {}) })) url.searchParams.set(key, value);
    return url.href;
  }

  // 单次交换只调用一次供应商，未知网络结果不能自动再消费同一授权码。
  async function exchange(input) {
    try {
      fields(input, ['code', 'codeVerifier']);
      if (typeof input.code !== 'string' || !/^[A-Za-z0-9_-]{1,4096}$/.test(input.code) || input.codeVerifier !== undefined && (typeof input.codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier))) throw new FeishuOAuthError('INVALID_FEISHU_REQUEST', '飞书授权参数无效，请重新连接。');
      const form = { grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, code: input.code, redirect_uri: redirect, scope: requested.join(' '), ...(input.codeVerifier ? { code_verifier: input.codeVerifier } : {}) };
      const response = await http(FEISHU_OAUTH_ENDPOINTS[version], { method: 'POST', headers: { 'Content-Type': version === 'v3' ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8', Accept: 'application/json' }, body: version === 'v3' ? new URLSearchParams(form).toString() : JSON.stringify(form) });
      let result;
      try { result = JSON.parse(response.text); } catch { throw new FeishuOAuthError('FEISHU_INVALID_TOKEN_RESPONSE', '飞书授权结果暂时无法核对，请重新连接。'); }
      if (!Number.isInteger(response.status) || response.status < 200 || response.status >= 300 || result?.code !== 0 || result?.error) throw upstreamError(result?.code);
      if (!text(result.access_token) || result.token_type !== 'Bearer') throw new FeishuOAuthError('FEISHU_INVALID_TOKEN_RESPONSE', '飞书没有返回有效的个人授权，请重新连接。');
      if (!text(result.refresh_token)) throw new FeishuOAuthError('FEISHU_OFFLINE_ACCESS_REQUIRED', '飞书没有返回持续访问授权，请补充权限后重新连接。');
      const granted = actualScopes(result.scope), at = clock();
      if (!Number.isSafeInteger(at) || at < 0) throw new FeishuOAuthError('INVALID_FEISHU_CLOCK', '授权服务时间无效，请稍后再试。');
      return { type: 'user', appId: clientId, appSecret: clientSecret, accessToken: result.access_token, refreshToken: result.refresh_token, expiresAt: expires(result.expires_in, at), ...(result.refresh_token_expires_in !== undefined ? { refreshExpiresAt: expires(result.refresh_token_expires_in, at) } : {}), oauthVersion: version, scope: granted };
    } catch (error) {
      if (error instanceof FeishuOAuthError) throw error;
      throw new FeishuOAuthError('FEISHU_TOKEN_UNAVAILABLE', '暂时没有取得飞书授权结果，请重新连接。');
    }
  }
  return Object.freeze({ authorizationUrl, exchange });
}
