// 统一模型的回环网关：只暴露固定OpenAI兼容接口，复用独立服务的登录和文件锁，不复制凭据。
import http from 'node:http';
import { createRuntimeInvoker } from './runtime-rpc.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { GatewayError, toResponses, toCompletion, completionEvents } from './model-gateway-protocol.mjs';
import { validModelRequestOptions } from './model-request-options.mjs';
import { isBoundedVisionRequest, MODEL_REQUEST_BYTES, VISION_REQUEST_BYTES } from './model-image-request.mjs';

const MAX_OUTPUT = 4 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1']);

// 配置只接受明确的回环IP，不解析可能变化的主机名。
function listenAddress(host, port, ephemeral = false) {
  if (!LOOPBACK.has(host) || !Number.isInteger(port) || port < (ephemeral ? 0 : 1) || port > 65535) throw new Error('模型网关只能监听明确的回环地址和有效端口');
}
// 所有接口都必须使用较长的Bearer令牌。
function validateToken(token) {
  if (typeof token !== 'string' || !/^[\x21-\x7E]{24,512}$/.test(token)) throw new Error('模型网关访问令牌需要至少24个非空白字符');
}
// 比较令牌时不把令牌或长度写入日志。
function authorized(header, token) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice(7)), expected = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
// 固定响应头避免浏览器缓存或猜测内容类型。
function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify(value));
}
// 请求体有字节上限，UTF-8或JSON错误不会回显原始请求。
async function body(request, maximum) {
  const declared = Number(request.headers['content-length']);
  if (declared > maximum) { request.resume(); throw new GatewayError(413, 'request_too_large', '请求内容超过网关限制'); }
  const chunks = []; let bytes = 0;
  for await (const chunk of request) { bytes += chunk.length; if (bytes > maximum) throw new GatewayError(413, 'request_too_large', '请求内容超过网关限制'); chunks.push(chunk); }
  let input;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new GatewayError(400, 'invalid_json', '请求需要有效的 UTF-8 JSON'); }
  if (bytes > MODEL_REQUEST_BYTES && !isBoundedVisionRequest(input)) {
    throw new GatewayError(413, 'request_too_large', '请求内容超过网关限制');
  }
  return input;
}
// 提供商授权和配额状态保留HTTP语义；其他错误统一隐藏原始诊断。
function upstreamResult(result) {
  if (!result || result.ok === false) {
    const status = result?.statusCode;
    if ([401, 403, 429].includes(status)) {
      const defaults = { 401: 'ChatGPT登录已失效，请在独立服务器重新登录。', 403: '当前ChatGPT账号暂时无法使用这项模型能力。', 429: 'ChatGPT用量暂时受限，请稍后再试。' };
      const reply = result.reply;
      const safe = typeof reply === 'string' && reply.trim() && reply.length <= 500 && !/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]|bearer\s+|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|schema|stack|https?:\/\//i.test(reply);
      throw new GatewayError(status, status === 429 ? 'chatgpt_rate_limited' : status === 401 ? 'chatgpt_auth_required' : 'chatgpt_permission_denied', safe ? reply : defaults[status]);
    }
    throw new GatewayError(502, 'upstream_unavailable', '统一模型服务暂时不可用，请稍后再试');
  }
  return result;
}
// 只从状态中读取可公开的模型名称，不返回任何登录或账户资料。
async function modelList(invoke) {
  const status = upstreamResult(await invoke('chatgpt_status', {}));
  return ['auto', 'fast', 'thinking'].map(mode => ({ id: `navi-${mode}`, object: 'model', created: 0, owned_by: 'navi', ...(typeof status.models?.[`${mode}Name`] === 'string' ? { name: status.models[`${mode}Name`] } : {}) }));
}

// 返回可listen/close的HTTP服务；覆盖listen只允许本构造器审核过的回环绑定。
export function createModelGateway({ host = '127.0.0.1', port = 0, token, invoke, requestOptions = {} }) {
  listenAddress(host, port, true); validateToken(token);
  if (typeof invoke !== 'function') throw new Error('模型网关缺少独立服务调用器');
  if (!validModelRequestOptions(requestOptions)) throw new Error('模型网关请求选项配置无效');
  const enabledOptions = structuredClone(requestOptions);
  let largeRequestActive = false;
  const server = http.createServer(async (request, response) => {
    let ownsLargeRequest = false;
    try {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) || !authorized(request.headers.authorization, token)) {
        request.resume(); json(response, 401, { error: { type: 'authentication_error', code: 'unauthorized', message: '需要有效的网关访问令牌' } }); return;
      }
      const retryCount = request.headers['x-stainless-retry-count'];
      if (retryCount !== undefined) {
        if (typeof retryCount !== 'string' || !/^\d+$/.test(retryCount) || !Number.isSafeInteger(Number(retryCount))) throw new GatewayError(400, 'invalid_retry_count', 'SDK重试标记无效');
        if (Number(retryCount) > 0) { request.resume(); throw new GatewayError(409, 'automatic_retry_blocked', '网关没有自动重放这次请求。请先核对上次结果，再由用户重新发起。'); }
      }
      if (request.url === '/health' && request.method === 'GET') { const models = await modelList(invoke); json(response, 200, { ok: true, service: 'navi-model-gateway', models: models.map(model => model.id) }); return; }
      if (request.url === '/v1/models' && request.method === 'GET') { json(response, 200, { object: 'list', data: await modelList(invoke) }); return; }
      if (request.url !== '/v1/chat/completions') { request.resume(); throw new GatewayError(404, 'not_found', '接口不存在'); }
      if (request.method !== 'POST') { request.resume(); throw new GatewayError(405, 'method_not_allowed', '这个接口需要POST请求'); }
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new GatewayError(415, 'unsupported_media_type', '请求需要 application/json');
      const declared = Number(request.headers['content-length']);
      const large = declared > MODEL_REQUEST_BYTES && declared <= VISION_REQUEST_BYTES;
      if (large) {
        if (largeRequestActive) { request.resume(); throw new GatewayError(429, 'vision_busy', '图片正在处理，请稍后再试'); }
        ownsLargeRequest = largeRequestActive = true;
      }
      const converted = toResponses(await body(request, large ? VISION_REQUEST_BYTES : MODEL_REQUEST_BYTES), enabledOptions);
      const upstream = upstreamResult(await invoke('chatgpt_complete', converted.input));
      const completion = toCompletion(upstream, converted.model, converted.input);
      const payload = converted.stream ? completionEvents(completion, converted.includeUsage) : JSON.stringify(completion);
      if (Buffer.byteLength(payload) > MAX_OUTPUT) throw new GatewayError(502, 'upstream_response_too_large', '模型返回内容超过网关限制');
      if (response.destroyed) return;
      // 实际模型名只接受短ASCII标识，不能把响应原文、URL或控制字符放入HTTP头。
      if (typeof upstream.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(upstream.model)) response.setHeader('x-navi-actual-model', upstream.model);
      if (converted.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' });
        response.end(payload);
      } else json(response, 200, completion);
    } catch (error) {
      if (response.destroyed || response.headersSent) { response.end(); return; }
      const known = error instanceof GatewayError;
      const type = known && error.status === 401 ? 'authentication_error' : known && error.status === 403 ? 'permission_error' : known && error.status === 429 ? 'rate_limit_error' : known && error.status < 500 ? 'invalid_request_error' : 'server_error';
      json(response, known ? error.status : 502, { error: { type, code: known ? error.code : 'upstream_unavailable', message: known ? error.message : '统一模型服务暂时不可用，请稍后再试' } });
    } finally {
      if (ownsLargeRequest) largeRequestActive = false;
    }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000;
  const originalListen = server.listen.bind(server);
  // 调用方不能通过listen参数意外把专用网关公开到所有网卡。
  server.listen = (value = port, second, third) => {
    let selectedHost = host, selectedPort = port, callback;
    if (typeof value === 'number') { selectedPort = value; if (typeof second === 'string') { selectedHost = second; callback = third; } else callback = second; }
    else if (typeof value === 'function') callback = value;
    else if (value && typeof value === 'object' && Object.keys(value).every(key => ['host', 'port'].includes(key))) { selectedHost = value.host ?? host; selectedPort = value.port ?? port; callback = second; }
    else throw new Error('模型网关只支持回环TCP监听');
    listenAddress(selectedHost, selectedPort, true);
    return originalListen({ host: selectedHost, port: selectedPort }, callback);
  };
  return server;
}

// STDIO调用共享独立服务文件锁；只启动固定程序、固定入口，不通过shell执行请求内容。
export function createStdioInvoker(config, { spawnImpl = spawn } = {}) {
  for (const key of ['workspaceConfig', 'entryPath', 'lockFile']) if (typeof config[key] !== 'string' || !path.isAbsolute(config[key])) throw new Error('独立模型入口必须使用绝对配置路径');
  return (action, input = {}) => new Promise((resolve, reject) => {
    if (!['chatgpt_complete', 'chatgpt_status'].includes(action)) { reject(new Error('不支持的模型服务操作')); return; }
    const envelope = JSON.stringify({ action: 'workspace_v2', request: { action, input } });
    const maximum = action === 'chatgpt_complete' && isBoundedVisionRequest(input) ? VISION_REQUEST_BYTES : MODEL_REQUEST_BYTES;
    if (Buffer.byteLength(envelope) > maximum) { reject(new Error('模型请求超过限制')); return; }
    let child;
    try { child = spawnImpl('/usr/bin/flock', ['-w', '55', config.lockFile, '/usr/bin/node', config.entryPath, '--stdio'], { env: { ...process.env, NAVI_V2_CONFIG: config.workspaceConfig }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch { reject(new Error('独立模型入口无法启动')); return; }
    const chunks = []; let bytes = 0, settled = false;
    // 所有出口只结束一次；错误不会导致第二次调用或重新发送请求。
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(result); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error('独立模型服务等待超时')); }, 125000);
    child.on('error', () => finish(new Error('独立模型入口无法启动')));
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > MAX_OUTPUT) { child.kill('SIGKILL'); finish(new Error('独立模型返回超过限制')); } else chunks.push(chunk); });
    child.stdout.on('error', () => finish(new Error('独立模型返回未完成')));
    // stderr只排空，不转发给HTTP调用方或日志，避免泄露提供商原始诊断。
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => finish(new Error('独立模型请求未送达')));
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) { finish(new Error('独立模型入口未完成请求')); return; }
      try { const result = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!result || typeof result !== 'object') throw new Error('invalid'); finish(null, result); }
      catch { finish(new Error('独立模型返回格式无效')); }
    });
    child.stdin.end(envelope);
  });
}

// 命令行只从指定配置读取令牌和入口，不读取其他业务的凭据文件。
export async function startFromConfig(filename = process.env.NAVI_GATEWAY_CONFIG) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('请通过 NAVI_GATEWAY_CONFIG 指定绝对配置文件路径');
  const config = JSON.parse(await fs.readFile(filename, 'utf8'));
  listenAddress(config.host, config.port); validateToken(config.token);
  const server = createModelGateway({ ...config, invoke: config.runtime ? createRuntimeInvoker(config.runtime) : createStdioInvoker(config) });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(resolve); });
  return server;
}

// 直接运行时仅输出通用启动状态，不输出令牌、原始配置或提供商错误。
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await startFromConfig(); console.log('Navi 模型网关已启动'); }
  catch { console.error('Navi 模型网关启动失败，请检查独立配置和服务日志'); process.exitCode = 1; }
}
