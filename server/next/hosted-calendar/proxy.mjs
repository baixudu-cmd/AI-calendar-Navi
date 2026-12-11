// 原生日历请求先核验本人专用密码，再代理给私有Radicale；只读订阅使用独立凭据和固定集合。
import {createHash} from 'node:crypto';
import { HostedAccessError } from './access.mjs';

const METHODS = new Set(['OPTIONS', 'PROPFIND', 'REPORT', 'GET', 'HEAD', 'PUT', 'DELETE', 'MKCALENDAR', 'PROPPATCH', 'MOVE', 'COPY', 'LOCK', 'UNLOCK']);
const READ_ROOT = new Set(['OPTIONS', 'PROPFIND', 'GET', 'HEAD']);
const REQUEST_HEADERS = ['content-type', 'depth', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if', 'prefer', 'brief', 'overwrite', 'lock-token', 'timeout'];
const RESPONSE_HEADERS = ['content-type', 'etag', 'last-modified', 'dav', 'allow', 'ms-author-via', 'preference-applied', 'retry-after'];

// 公网入口必须有固定来源；本机HTTP仅用于显式隔离测试。
function origin(value, development) { let parsed; try { parsed = new URL(value); } catch { throw new TypeError('专属日历公开地址无效。'); } if (parsed.username || parsed.password || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname) || parsed.protocol !== 'https:' && !(development && parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))) throw new TypeError('专属日历公开地址无效。'); return parsed; }
// 路径必须是原始请求目标，先拒绝穿越与编码绕过，再交给后端处理协议。
function target(value) { if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\x00-\x1f\x7f#\\]/.test(value)) throw new HostedAccessError('INVALID_DAV_PATH', '日历路径无效。'); const index = value.indexOf('?'); return { pathname: index < 0 ? value : value.slice(0, index), query: index < 0 ? '' : value.slice(index) }; }
// 对每一段只接受一次规范解码，不能把斜杠、控制字符或父目录带入后端路径。
function segments(pathname) { const raw = pathname.split('/').slice(1); for (let index = 0; index < raw.length; index++) { const part = raw[index]; if (!part && index === raw.length - 1) continue; let decoded; try { decoded = decodeURIComponent(part); } catch { throw new HostedAccessError('INVALID_DAV_PATH', '日历路径无效。'); } if (!part || decoded === '.' || decoded === '..' || /[\/\\\x00-\x1f\x7f]/.test(decoded) || /%[a-f0-9]{2}/i.test(decoded)) throw new HostedAccessError('INVALID_DAV_PATH', '日历路径无效。'); } return raw.filter(Boolean).map(part => decodeURIComponent(part)); }
// 发现根目录允许只读请求，其他请求只能落到本人canonical用户名下。
function ownPath(pathname, username, method) { const parts = segments(pathname); if (!parts.length) { if (!READ_ROOT.has(method)) throw new HostedAccessError('DAV_ROOT_READ_ONLY', '请指定本人的日历集合。', 403); return; } if (parts[0] !== username) throw new HostedAccessError('DAV_SCOPE_MISMATCH', '不能访问其他人的日历。', 403); }
// 账户密码与代理身份头不进入后端，条件请求只保留协议需要的受限字段。
function requestHeaders(request) { const result = {}; for (const name of REQUEST_HEADERS) { const value = request.headers[name]; if (value !== undefined) { if (typeof value !== 'string' || value.length > 8192 || /[\r\n\x00]/.test(value)) throw new HostedAccessError('INVALID_DAV_HEADER', '日历请求头无效。'); result[name] = value; } } return result; }
// 请求正文有界，超过限制时不把已读的一半日程交给供应商。
async function body(request, maximum) { const declared = request.headers['content-length']; if (declared !== undefined && (!/^\d+$/.test(String(declared)) || Number(declared) > maximum)) throw new HostedAccessError('DAV_BODY_LIMIT', '日历内容过大。', 413); const chunks = []; let size = 0; for await (const chunk of request.iterator({ destroyOnReturn: false })) { const value = Buffer.from(chunk); size += value.length; if (size > maximum) throw new HostedAccessError('DAV_BODY_LIMIT', '日历内容过大。', 413); chunks.push(value); } return Buffer.concat(chunks); }
// 授权和订阅响应都不允许共享缓存或作为脚本执行。
function privateHeaders(response) { response.setHeader('Cache-Control', 'no-store'); response.setHeader('X-Content-Type-Options', 'nosniff'); response.setHeader('Referrer-Policy', 'no-referrer'); response.setHeader('Content-Security-Policy', "default-src 'none';base-uri 'none';frame-ancestors 'none';sandbox"); }
// 任意异常只返回固定文案，不能泄露后端地址、堆栈或供应商响应正文。
function errorResponse(response, error, dav) { const known = error instanceof HostedAccessError, status = known ? error.status : 502; privateHeaders(response); if (dav && status === 401) response.setHeader('WWW-Authenticate', 'Basic realm="Navi Calendar", charset="UTF-8"'); response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end(known ? error.message : '日历服务暂时不可用，请稍后再试。'); }
// 后端可能使用Headers或普通对象，公开时只选固定头。
function headerValue(headers, name) { return typeof headers?.get === 'function' ? headers.get(name) : headers?.[name] ?? headers?.[name.toLowerCase()]; }

// 后端端口由宿主固定配置，客户端没有选择内网地址的入口。
export function createHostedDavRouter({ access, backend, activity, publicUrl, development = false, maxBodyBytes = 1024 * 1024, maxResponseBytes = 8 * 1024 * 1024, timeoutMs = 30000, onError = () => {} } = {}) {
  if (!access?.authenticateBasic || !access?.authenticateFeed || !backend?.request || ![maxBodyBytes, maxResponseBytes, timeoutMs].every(value => Number.isSafeInteger(value) && value > 0)) throw new TypeError('专属日历代理需要认证、固定后端和有效限额。');
  const base = origin(publicUrl, development);
  // 后端只调用一次，超时不自动重试可能已经接受的日历写入。
  async function request(input) { let timer; try { return await Promise.race([backend.request(input), new Promise((_, reject) => { timer = setTimeout(() => reject(new HostedAccessError('DAV_BACKEND_TIMEOUT', '日历操作结果还需要核对，请先刷新后再试。', 504)), timeoutMs); })]); } finally { clearTimeout(timer); } }
  // 写回前核对响应大小和重定向，私有后端不能把客户端带到其他用户或内部地址。
  function send(response, result, username, method, feed = false) {
    if (!result || !Number.isInteger(result.status) || result.status < 200 || result.status > 599) throw new HostedAccessError('INVALID_DAV_RESPONSE', '日历服务返回了无效结果。', 502);
    if (result.status >= 500) throw new HostedAccessError('DAV_BACKEND_UNAVAILABLE', '日历服务暂时不可用，请稍后再试。', 502);
    const content = Buffer.isBuffer(result.body) ? result.body : Buffer.from(result.text ?? result.body ?? '', 'utf8');
    if (content.length > maxResponseBytes) throw new HostedAccessError('DAV_RESPONSE_LIMIT', '日历数据过多，请缩小读取范围。', 502);
    privateHeaders(response);
    for (const name of RESPONSE_HEADERS) { const value = headerValue(result.headers, name); if (typeof value === 'string' && !/[\r\n\x00]/.test(value)) response.setHeader(name, value); }
    const location = headerValue(result.headers, 'location');
    if (location) { const next = new URL(location, base); if (feed || next.username || next.password || next.origin !== base.origin || next.search || next.hash || !next.pathname.startsWith('/dav/')) throw new HostedAccessError('INVALID_DAV_REDIRECT', '日历服务返回了无效跳转。', 502); ownPath(next.pathname.slice(4), username, 'GET'); response.setHeader('Location', next.href); }
    if (feed) { if (result.status >= 300 || !content.toString('utf8').includes('BEGIN:VCALENDAR')) throw new HostedAccessError('INVALID_CALENDAR_FEED', '这份日历订阅暂时无法读取。', 502); response.setHeader('Content-Type', 'text/calendar; charset=utf-8'); response.setHeader('Content-Disposition', 'attachment; filename="navi-calendar.ics"'); }
    response.writeHead(result.status); response.end(method === 'HEAD' || result.status === 204 || result.status === 304 ? undefined : content);
  }
  // 原生客户端使用Basic密码；只读feed秘密绝不进入可编辑路径。
  async function handle(requestValue, response) {
    const raw = requestValue.url || '';
    if (raw !== '/dav' && !raw.startsWith('/dav/') && !raw.startsWith('/dav?') && !raw.startsWith('/feeds/')) return false;
    const dav = raw.startsWith('/dav');
    try {
      const parsed = target(raw), host = requestValue.headers.host;
      if (typeof host !== 'string' || new URL(base.protocol + '//' + host).origin !== base.origin) throw new HostedAccessError('DAV_HOST_INVALID', '请使用专属日历的服务器地址。', 403);
      const method = requestValue.method || 'GET';
      if (!dav) {
        const match = /^\/feeds\/([A-Za-z0-9_-]{43})\.ics$/.exec(parsed.pathname);
        if (!match || parsed.query) throw new HostedAccessError('FEED_NOT_FOUND', '没有找到这份日历订阅。', 404);
        if (!['GET', 'HEAD'].includes(method)) throw new HostedAccessError('FEED_READ_ONLY', '日历订阅只能读取，不能修改。', 405);
        const principal = await access.authenticateFeed(match[1]);
        const result = await request({ username: principal.username, path: '/' + principal.username + '/calendar/', method: 'GET', headers: {} });
        send(response, result, principal.username, method, true); return true;
      }
      if (!METHODS.has(method)) throw new HostedAccessError('DAV_METHOD_UNSUPPORTED', '日历服务不支持这个操作。', 405);
      const principal = await access.authenticateBasic(requestValue.headers.authorization), suffix = parsed.pathname.slice(4) || '/';
      ownPath(suffix, principal.username, method);
      const headers = requestHeaders(requestValue);
      if (['MOVE', 'COPY'].includes(method)) {
        const rawDestination = requestValue.headers.destination; if (typeof rawDestination !== 'string' || rawDestination.length > 4096 || /[\r\n\x00]/.test(rawDestination)) throw new HostedAccessError('INVALID_DAV_DESTINATION', '日历移动目标无效。');
        const destination = new URL(rawDestination, base);
        if (destination.username || destination.password || destination.origin !== base.origin || destination.search || destination.hash || !destination.pathname.startsWith('/dav/')) throw new HostedAccessError('INVALID_DAV_DESTINATION', '只能移动到本人的日历。', 403);
        // 校验原始编码路径，不能利用URL自动规范化把父目录隐藏掉。
        const rawPath = rawDestination.startsWith('/') ? rawDestination : rawDestination.slice(rawDestination.indexOf('/', rawDestination.indexOf('://') + 3));
        if (!rawPath.startsWith('/dav/')) throw new HostedAccessError('INVALID_DAV_DESTINATION', '日历移动目标无效。');
        ownPath(rawPath.slice(4), principal.username, 'PUT'); headers.destination = destination.href;
      }
      const payload = await body(requestValue, maxBodyBytes);let claim,started=false,result;
      try{
        if(activity&&!['OPTIONS','PROPFIND','REPORT','GET','HEAD'].includes(method)){
          claim=await activity.begin(principal.scope,{kind:'calendar_write',method,metadata:{resourcePath:suffix,...(method==='PUT'?{payloadHash:createHash('sha256').update(payload).digest('hex')}:{}),...(headers['if-match']?{ifMatch:headers['if-match']}:{}),...(headers['if-none-match']?{ifNoneMatch:headers['if-none-match']}:{})}});
          await activity.start(principal.scope,{activityId:claim.activityId});
        }
        started=true;result=await request({username:principal.username,path:suffix+parsed.query,method,headers,...(payload.length?{body:payload}:{})});
        if(claim){const outcome=result.status>=200&&result.status<300?'completed':result.status>=400&&result.status<500&&![408,499].includes(result.status)?'not_written':'uncertain';await activity.finish(principal.scope,{activityId:claim.activityId,outcome});if(outcome==='uncertain')await activity.verify(principal.scope,{activityId:claim.activityId});}
      }catch(error){if(claim)try{await activity.finish(principal.scope,{activityId:claim.activityId,outcome:started?'uncertain':'not_written'});if(started)await activity.verify(principal.scope,{activityId:claim.activityId});}catch{/* 已发生或未知的请求保留核对记录，不能重发设备写入。 */}throw error;}
      send(response, result, principal.username, method); return true;
    } catch (error) { requestValue.resume(); try { onError({ code: error instanceof HostedAccessError ? error.code : 'HOSTED_DAV_FAILED' }); } catch {} if (!response.headersSent) errorResponse(response, error, dav); else response.end(); return true; }
  }
  return { handle };
}
