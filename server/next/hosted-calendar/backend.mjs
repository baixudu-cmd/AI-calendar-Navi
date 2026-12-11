// 专属日历后端只连接固定回环 Radicale，并由宿主覆盖可信身份与外部路径。
import { request as httpRequest } from 'node:http';

const METHODS = new Set(['OPTIONS', 'PROPFIND', 'REPORT', 'GET', 'HEAD', 'PUT', 'DELETE', 'MKCALENDAR', 'MKCOL', 'PROPPATCH', 'MOVE', 'COPY']);
const REQUEST_HEADERS = new Set(['accept', 'content-type', 'depth', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if', 'destination', 'overwrite', 'prefer', 'brief', 'content-language', 'user-agent']);

export class HostedBackendError extends Error {
  // 错误分类不包含后端正文、凭据、主机配置或请求内容。
  constructor(code, message) { super(message); this.name = 'HostedBackendError'; this.code = code; }
}
// 用户路径只允许当前专属用户名，保留合法编码文件名，拒绝路径穿越和二次解码绕过。
function ownedPath(value, username) {
  if (typeof value !== 'string' || value.length > 8192 || !value.startsWith('/') || value.startsWith('//') || /[\x00-\x20\x7f\\?#]/.test(value)) throw new HostedBackendError('HOSTED_INVALID_PATH', '专属日历路径无效。');
  const parts = value.split('/');
  for (const part of parts.slice(1)) {
    let decoded; try { decoded = decodeURIComponent(part); } catch { throw new HostedBackendError('HOSTED_INVALID_PATH', '专属日历路径无效。'); }
    if (decoded === '.' || decoded === '..' || /[\x00-\x1f\x7f/\\%]/.test(decoded)) throw new HostedBackendError('HOSTED_INVALID_PATH', '专属日历路径无效。');
  }
  if (value !== '/' && parts[1] !== username) throw new HostedBackendError('HOSTED_PATH_FORBIDDEN', '不能访问其他人的专属日历。');
  return value;
}
// 实际网络使用 node:http，明确设置 Host，不能依赖 fetch 对保留请求头的处理。
function localTransport(url, init, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: init.method, headers: init.headers, agent: false }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > maxBytes) { response.destroy(); reject(new HostedBackendError('HOSTED_BACKEND_RESPONSE_LIMIT', '专属日历返回的数据过多，请缩小读取范围。')); } else chunks.push(chunk); });
      response.on('end', () => resolve({ status: response.statusCode, headers: new Headers(Object.entries(response.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, Array.isArray(value) ? value.join(', ') : value]])), text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', () => reject(new HostedBackendError('HOSTED_BACKEND_UNAVAILABLE', '暂时连不上专属日历，请稍后重试。')));
    });
    request.setTimeout(timeoutMs, () => { request.destroy(); reject(new HostedBackendError('HOSTED_BACKEND_TIMEOUT', '专属日历响应有点久，请先核对结果。')); });
    request.on('error', () => reject(new HostedBackendError('HOSTED_BACKEND_UNAVAILABLE', '暂时连不上专属日历，请稍后重试。')));
    request.end(init.body);
  });
}

// 回环地址与公共源由服务器配置，客户端不能指定上游或可信身份。
export function createRadicaleBackend({ url, publicUrl, fetch: injectedFetch, timeoutMs = 15000, maxBytes = 2 * 1024 * 1024 } = {}) {
  let upstream, external;
  try { upstream = new URL(url); external = new URL(publicUrl); } catch { throw new HostedBackendError('HOSTED_BACKEND_CONFIG', '专属日历后端尚未配置。'); }
  if (upstream.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(upstream.hostname) || !upstream.port || upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash || external.protocol !== 'https:' && !(external.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(external.hostname)) || external.username || external.password || external.pathname !== '/' || external.search || external.hash || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000 || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16 * 1024 * 1024 || injectedFetch !== undefined && typeof injectedFetch !== 'function') throw new HostedBackendError('HOSTED_BACKEND_CONFIG', '专属日历后端配置无效。');
  // Destination 仍使用外部挂载地址，Radicale 按 SCRIPT_NAME=/dav 识别资源。
  function destination(value, username) { let target; try { target = new URL(value, external); } catch { throw new HostedBackendError('HOSTED_INVALID_DESTINATION', '目标日历路径无效。'); } if (target.origin !== external.origin || !target.pathname.startsWith('/dav/') || target.search || target.hash) throw new HostedBackendError('HOSTED_INVALID_DESTINATION', '不能把日程移动到其他站点。'); ownedPath(target.pathname.slice(4), username); return target.href; }
  // 不把回环跳转或其他用户的路径暴露给客户端。
  function location(value, username) { let target; try { target = new URL(value, upstream); } catch { throw new HostedBackendError('HOSTED_INVALID_RESPONSE', '专属日历返回的地址无效。'); } if (![upstream.origin, external.origin].includes(target.origin) && !(target.protocol === 'http:' && target.host === external.host)) throw new HostedBackendError('HOSTED_INVALID_RESPONSE', '专属日历返回了其他站点的地址。'); let pathname = target.pathname; if (!pathname.startsWith('/dav')) pathname = '/dav' + pathname; ownedPath(pathname.slice(4) || '/', username); return external.origin + pathname + target.search; }
  async function request(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['username', 'path', 'method', 'headers', 'body'].includes(key)) || typeof input.username !== 'string' || !/^navi_[a-f0-9]{64}$/.test(input.username) || !METHODS.has(input.method)) throw new HostedBackendError('HOSTED_INVALID_REQUEST', '专属日历请求无效。');
    const pathname = ownedPath(input.path, input.username), headers = {};
    try { for (const [key, value] of new Headers(input.headers || {})) if (REQUEST_HEADERS.has(key)) headers[key] = key === 'destination' ? destination(value, input.username) : value; } catch (error) { if (error instanceof HostedBackendError) throw error; throw new HostedBackendError('HOSTED_INVALID_REQUEST', '专属日历请求头无效。'); }
    let body; if (input.body !== undefined && input.body !== null) { if (typeof input.body !== 'string' && !(input.body instanceof Uint8Array)) throw new HostedBackendError('HOSTED_INVALID_REQUEST', '专属日历内容无效。'); body = Buffer.from(input.body); if (body.length > maxBytes) throw new HostedBackendError('HOSTED_BODY_LIMIT', '这项日程的数据过大。'); }
    Object.assign(headers, { Host: external.host, 'X-Remote-User': input.username, 'X-Script-Name': '/dav' });
    if (body) headers['Content-Length'] = String(body.length);
    let response;
    try {
      if (injectedFetch) {
        const result = await injectedFetch(new URL(pathname, upstream).href, { method: input.method, headers, ...(body ? { body } : {}), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        let size = 0; const chunks = [];
        if (result.body?.getReader) { const reader = result.body.getReader(); for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > maxBytes) { await reader.cancel(); throw new HostedBackendError('HOSTED_BACKEND_RESPONSE_LIMIT', '专属日历返回的数据过多。'); } chunks.push(Buffer.from(item.value)); } }
        else { const text = await result.text(); if (Buffer.byteLength(text) > maxBytes) throw new HostedBackendError('HOSTED_BACKEND_RESPONSE_LIMIT', '专属日历返回的数据过多。'); chunks.push(Buffer.from(text)); }
        response = { status: result.status, headers: new Headers(result.headers), text: Buffer.concat(chunks).toString('utf8') };
      } else response = await localTransport(new URL(pathname, upstream), { method: input.method, headers, body }, timeoutMs, maxBytes);
    } catch (error) { if (error instanceof HostedBackendError) throw error; throw new HostedBackendError('HOSTED_BACKEND_UNAVAILABLE', '暂时没有取得专属日历的结果，请先核对，不要重复提交。'); }
    if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599) throw new HostedBackendError('HOSTED_INVALID_RESPONSE', '专属日历没有返回有效结果。');
    for (const name of ['location', 'content-location']) if (response.headers.has(name)) response.headers.set(name, location(response.headers.get(name), input.username));
    for (const name of ['set-cookie', 'x-remote-user', 'x-script-name', 'authorization']) response.headers.delete(name);
    return response;
  }
  return { request };
}
