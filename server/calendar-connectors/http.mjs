// 统一处理日历网络请求：限制公网地址、重定向、响应大小和超时，不在错误中暴露凭据。
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import https from 'node:https';

export class CalendarError extends Error {
  // 给调用方提供可展示的中文消息和不含凭据的错误代码。
  constructor(message, code = 'CALENDAR_ERROR') { super(message); this.name = 'CalendarError'; this.code = code; }
}

// 拒绝回环、私网、链路本地、保留地址及 IPv4 映射的私网地址。
export function isPublicAddress(address) {
  const ip = String(address).toLowerCase();
  if (ip.startsWith('::ffff:')) return isPublicAddress(ip.slice(7));
  if (isIP(ip) === 6) return /^[23][0-9a-f]{3}:/.test(ip) && !ip.startsWith('2001:db8:');
  if (isIP(ip) !== 4) return false;
  const [a,b] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && [0,168].includes(b)) || (a === 198 && [18,19,51].includes(b)) || (a === 203 && b === 0));
}

// 在每次连接前解析公网地址；真实请求固定使用该地址，避免 DNS 二次解析绕过检查。
export async function publicEndpoint(value, lookup = dnsLookup) {
  let url;
  try { url = new URL(value); } catch { throw new CalendarError('日历地址格式无效。', 'INVALID_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new CalendarError('日历地址必须使用不含账户密码的公网 HTTPS 地址。', 'INVALID_URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try { addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true }); } catch { throw new CalendarError('无法解析日历服务器地址。', 'DNS_FAILED'); }
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new CalendarError('日历地址不能指向内网或保留地址。', 'PRIVATE_URL');
  return { url, address: addresses[0] };
}

// 直接请求经过检查的地址，同时保留 TLS 证书主机名校验。
function pinnedRequest(url, address, init, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: init.method || 'GET', headers: init.headers, lookup: (_host, options, callback) => options?.all ? callback(null, [address]) : callback(null, address.address, address.family) }, response => {
      const chunks = []; let bytes = 0;
      response.on('data', chunk => { bytes += chunk.length; if (bytes > maxBytes) req.destroy(new CalendarError('日历服务器响应过大。', 'RESPONSE_LIMIT')); else chunks.push(chunk); });
      response.on('end', () => resolve({ status: response.statusCode, headers: new Headers(response.headers), text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    const deadline=setTimeout(()=>req.destroy(new CalendarError('日历服务器响应超时。','TIMEOUT')),timeoutMs);
    req.on('close',()=>clearTimeout(deadline));
    req.setTimeout(timeoutMs, () => req.destroy(new CalendarError('日历服务器响应超时。', 'TIMEOUT')));
    req.on('error', reject); if (init.body) req.write(init.body); req.end();
  });
}

// 注入 fetch 供测试使用；实际网络连接始终固定已验证的公网 IP。
export function createHttp(options = {}) {
  const timeoutMs = options.timeoutMs || 25000, maxBytes = options.maxBytes || 2 * 1024 * 1024;
  return async (value, init = {}) => {
    let current = value;
    for (let redirects = 0; redirects <= 4; redirects++) {
      const { url, address } = await publicEndpoint(current, options.lookup);
      // 宿主在DNS与请求准备完成后核对本轮写入资格；异常直接阻止提交，不按网络错误隐藏。
      await options.beforeRequest?.(url.href,{method:init.method||'GET'});
      let result;
      try {
        if (options.fetch && options.fetch !== globalThis.fetch) {
          const response = await options.fetch(url.href, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
          if (Number(response.headers.get('content-length')) > maxBytes) throw new CalendarError('日历服务器响应过大。', 'RESPONSE_LIMIT');
          let text = '';
          if (response.body?.getReader) { const reader = response.body.getReader(); const chunks = []; let bytes = 0; for (;;) { const item = await reader.read(); if (item.done) break; bytes += item.value.length; if (bytes > maxBytes) { await reader.cancel(); throw new CalendarError('日历服务器响应过大。', 'RESPONSE_LIMIT'); } chunks.push(Buffer.from(item.value)); } text = Buffer.concat(chunks).toString('utf8'); }
          else { text = await response.text(); if (Buffer.byteLength(text) > maxBytes) throw new CalendarError('日历服务器响应过大。', 'RESPONSE_LIMIT'); }
          result = { status: response.status, headers: response.headers, text };
        } else result = await pinnedRequest(url, address, init, timeoutMs, maxBytes);
      } catch (error) { if (error instanceof CalendarError) throw error; throw new CalendarError(error.name === 'TimeoutError' || error.name === 'AbortError' ? '日历服务器响应超时。' : '无法连接日历服务器，请检查网络和账户。', 'NETWORK_FAILED'); }
      if ([301,302,303,307,308].includes(result.status)) {
        const location = result.headers.get('location'); if (!location) throw new CalendarError('日历服务器返回了无效跳转。');
        const next = new URL(location, url);
        // 账户密码只跟随同主机或同属 iCloud 的 HTTPS 跳转。
        if ((init.headers?.Authorization||init.body) && next.origin !== url.origin && !(url.hostname.endsWith('.icloud.com') && next.hostname.endsWith('.icloud.com'))) throw new CalendarError('日历服务器试图向其他站点转发账户凭据。', 'UNSAFE_REDIRECT');
        current = next.href; continue;
      }
      if (result.status === 401 || result.status === 403 && options.allowForbiddenResponse !== true) throw new CalendarError('日历账户授权无效或权限不足，请重新连接。', 'AUTH_REQUIRED');
      return result;
    }
    throw new CalendarError('日历服务器跳转次数过多。');
  };
}

// 只解析成功 JSON，不把服务器返回的敏感正文放入错误。
export function jsonResult(response, provider = '日历') {
  if (response.status < 200 || response.status >= 300) throw new CalendarError(`${provider}请求失败（HTTP ${response.status}）。`, `HTTP_${response.status}`);
  try { return JSON.parse(response.text); } catch { throw new CalendarError(`${provider}返回的数据格式无效。`, 'INVALID_RESPONSE'); }
}
