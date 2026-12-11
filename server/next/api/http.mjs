// 候选HTTP宿主仅监听回环入口，业务权限始终来自登录或可信微信报文。
import http from 'node:http';
import { createHash } from 'node:crypto';

// 读取有界UTF-8 JSON，不回显原始请求和底层错误。
async function body(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw Error('需要JSON请求');
  const chunks = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > 1024 * 1024) throw Error('请求内容过多'); chunks.push(chunk); }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

// 响应不允许缓存账号和聊天结果。
function send(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify(value));
}

// 反向代理可另行提供HTTPS；未配置可信代理时不相信转发头中的用户或IP。
export function createHttpServer({ application, host = '127.0.0.1', port = 0, onError = () => {}, portal, hostedDav }) {
  if (!['127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 0 || port > 65535) throw Error('候选服务需要明确回环地址');
  const server = http.createServer(async (request, response) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) { request.resume(); send(response, 403, { ok: false, reply: '访问未授权' }); return; }
    if (hostedDav) { try { if (await hostedDav.handle(request, response)) return; } catch { onError({code:'HOSTED_DAV_FAILED'}); if (!response.headersSent) send(response,503,{ok:false,reply:'日历暂时无法连接，请稍后再试。'}); else response.end(); return; } }
    if (portal) { try { if (await portal.handle(request, response)) return; } catch { onError({code:'PORTAL_HTTP_FAILED'}); if (!response.headersSent) send(response,500,{ok:false,reply:'日历设置暂时打不开，请稍后再试。'}); else response.end(); return; } }
    if (request.method === 'GET' && request.url === '/health') { send(response, 200, { ok: true, service: 'navi-next' }); return; }
    if (request.method !== 'POST' || request.url !== '/api') { request.resume(); send(response, 404, { ok: false, reply: '接口不存在' }); return; }
    try {
      const token = /^Bearer ([^\s]+)$/.exec(request.headers.authorization || '')?.[1];
      const context = { token, clientKey: createHash('sha256').update(request.socket.remoteAddress).digest('hex') };
      const result = await application.request(await body(request), context);
      send(response, result.status === 'queued' ? 202 : 200, result);
    } catch (error) {
      const unauthorized = ['unauthorized', 'forbidden', 'AUTHORIZATION_REVOKED'].includes(error.code);
      onError({ code: error.code || 'REQUEST_FAILED' });
      send(response, unauthorized ? 401 : 400, { ok: false, code: unauthorized ? 'UNAUTHORIZED' : 'REQUEST_FAILED', reply: unauthorized ? '请重新登录或核对访问权限' : '这次请求没有完成，请核对输入或稍后再试' });
    }
  });
  server.headersTimeout = 10000; server.requestTimeout = 180000; server.keepAliveTimeout = 5000;
  const listen = server.listen.bind(server);
  server.listen = callback => listen({ host, port }, callback);
  return server;
}
