// 日历网页只提供同源会话和账户接口，回环HTTP由独立HTTPS反向代理公开。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PortalError, FEISHU_CALLBACK, FEISHU_PERSONAL_CALLBACK, fields, publicError } from './contracts.mjs';

const ASSETS = new Set(['app.mjs', 'client.mjs', 'model.mjs', 'view.mjs', 'personal-data.mjs', 'styles.css']);
const WEB = fileURLToPath(new URL('./web/', import.meta.url));

// 页面请求最多16KB，不能通过账户设置上传大文件或业务附件。
async function body(request) { if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new PortalError('INVALID_PORTAL_INPUT', '请刷新页面后重试。'); let size = 0; const chunks = []; for await (const chunk of request) { size += chunk.length; if (size > 16384) throw new PortalError('INVALID_PORTAL_INPUT', '页面提交的信息过长。'); chunks.push(chunk); } try { return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw new PortalError('INVALID_PORTAL_INPUT', '页面提交的信息无效。'); } }
// 固定响应头不允许缓存授权、嵌入第三方页面或泄漏referrer。
function headers(response) { response.setHeader('Cache-Control', 'no-store'); response.setHeader('X-Content-Type-Options', 'nosniff'); response.setHeader('Referrer-Policy', 'no-referrer'); response.setHeader('X-Frame-Options', 'DENY'); response.setHeader('Content-Security-Policy', "default-src 'self';script-src 'self';style-src 'self';img-src 'self' data:;connect-src 'self';base-uri 'none';form-action 'self';frame-ancestors 'none';object-src 'none'"); }
// 响应仅包含业务投影，不序列化底层异常。
function json(response, status, value) { headers(response); response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(value)); }
// 不接受重复会话Cookie，防止Cookie影子覆盖。
function cookie(request, name) { const values = String(request.headers.cookie || '').split(';').map(value => value.trim()).filter(value => value.startsWith(name + '=')); return values.length === 1 ? values[0].slice(name.length + 1) : undefined; }

// handler返回true表示已经处理；其他路径继续交给原Navi业务API。
export function createPortalRouter({ portal, development = false, webDirectory = WEB, onError = () => {} }) {
  const origin = new URL(portal.origin), cookieName = development ? 'navi_calendar_session_dev' : '__Host-navi_calendar_session';
  // 公网Cookie只发送给当前HTTPS主机；本机调试显式改用非Secure回环Cookie。
  function sessionCookie(value) { return `${cookieName}=${value}; Path=${development ? '/connect' : '/'}; HttpOnly; SameSite=Lax; Max-Age=1800${development ? '' : '; Secure'}`; }
  async function handle(request, response) {
    try {
      let url; try { url = new URL(request.url, portal.origin); } catch { throw new PortalError('INVALID_PORTAL_INPUT', '页面地址无效。'); }
      if (url.pathname !== '/connect' && !url.pathname.startsWith('/connect/')) return false;
      if (request.headers.host !== origin.host) throw new PortalError('PORTAL_HOST_INVALID', '请通过微信中的日历设置链接打开。', 403);
      if (request.method === 'GET' && ['/connect', '/connect/'].includes(url.pathname)) { const content = await fs.readFile(path.join(webDirectory, 'index.html'), 'utf8'); headers(response); response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(content); return true; }
      if (request.method === 'GET' && url.pathname.startsWith('/connect/assets/')) { const name = url.pathname.slice('/connect/assets/'.length); if (!ASSETS.has(name) || url.search) throw new PortalError('PORTAL_NOT_FOUND', '页面资源不存在。', 404); const content = await fs.readFile(path.join(webDirectory, name), 'utf8'); headers(response); response.writeHead(200, { 'Content-Type': name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' }); response.end(content); return true; }
      if (request.method === 'GET' && url.pathname === '/connect/health') { json(response, 200, { ok: true, service: 'navi-calendar-portal' }); return true; }
      const sessionToken = cookie(request, cookieName);
      if (request.method === 'GET' && [FEISHU_CALLBACK, FEISHU_PERSONAL_CALLBACK].includes(url.pathname)) {
        for (const key of url.searchParams.keys()) if (!['state', 'code', 'error', 'error_description'].includes(key) || url.searchParams.getAll(key).length !== 1) throw new PortalError('OAUTH_STATE_INVALID', '飞书授权需要重新开始。');
        const result = await portal.callback(sessionToken, Object.fromEntries(url.searchParams), url.pathname === FEISHU_PERSONAL_CALLBACK); headers(response); response.writeHead(303, { Location: '/connect?connection=' + result.status }); response.end(); return true;
      }
      if (request.method !== 'POST' || !['/connect/session', '/connect/api','/connect/close-status'].includes(url.pathname)) throw new PortalError('PORTAL_NOT_FOUND', '页面接口不存在。', 404);
      if (request.headers.origin !== portal.origin) throw new PortalError('PORTAL_ORIGIN_INVALID', '请从原来的日历设置页面操作。', 403);
      const input = await body(request);
      if(url.pathname==='/connect/close-status'){fields(input,['receiptToken']);const result=await portal.closeStatus(input);json(response,200,result);return true;}
      if (url.pathname === '/connect/session') {
        fields(input, ['ticket']); const result = await portal.bootstrap({ ...input, sessionToken });
        if (result.cookieToken) response.setHeader('Set-Cookie', sessionCookie(result.cookieToken));
        json(response, 200, { ok: true, csrfToken: result.csrfToken, view: result.view }); return true;
      }
      const result = await portal.action(sessionToken, input, request.headers['x-navi-csrf']);
      // 服务端已撤销旧会话；晚到的退出结果不能用Cookie清除头覆盖浏览器的新会话。
      json(response, 200, result); return true;
    } catch (error) {
      request.resume(); const exposed = publicError(error); onError({ code: exposed.code });
      json(response, exposed.status, { ok: false, code: exposed.code, reply: exposed.message }); return true;
    }
  }
  return { handle };
}
