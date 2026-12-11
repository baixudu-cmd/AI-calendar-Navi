// 独立工作区入口：HTTP 仅监听回环地址，或使用专用 SSH forced-command；不加载旧 Navi 业务状态。
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createWorkspaceRuntime } from './workspace-v2/index.mjs';
import { createModelController, attachModelController } from './chatgpt-host.mjs';
import { createServerSecretStore } from './secure-store.mjs';
import { createAdminHandler } from './admin-runtime.mjs';
import { isBoundedVisionRequest, MODEL_REQUEST_BYTES, VISION_REQUEST_BYTES } from './model-image-request.mjs';

// 配置必须指向独立目录，原生产目录不可用作状态或密钥存储。
export async function createServerRuntime(config) {
  const secretStore = await createServerSecretStore(config.directory);
  // 旧模型配置只在实际调用旧通道时加载，ChatGPT和只读状态不依赖它。
  let loadedModelConfig;
  async function legacyConfig() { return loadedModelConfig ||= config.modelConfigFile ? JSON.parse(await fs.readFile(config.modelConfigFile, 'utf8')) : {
    name: process.env.NAVI_V2_MODEL, thinkingName: process.env.NAVI_V2_THINKING_MODEL,
    url: process.env.NAVI_V2_MODEL_URL, apiKey: process.env.NAVI_V2_MODEL_KEY
  }; }
  // 模型配置由独立环境提供，只复用用户明确选择的服务凭据。
  async function model(messages, { mode = 'fast' } = {}) {
    const modelConfig = await legacyConfig();
    const name = mode === 'thinking' ? modelConfig.thinkingName : modelConfig.name;
    if (!name || !modelConfig.url || !modelConfig.apiKey) throw new Error(mode === 'thinking' ? '独立服务尚未配置思考模型' : '独立服务尚未配置模型');
    const url = new URL(modelConfig.url);
    if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('模型地址必须使用 HTTPS');
    url.pathname = `${url.pathname.replace(/\/$/, '')}/chat/completions`;
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${modelConfig.apiKey}` }, body: JSON.stringify({ model: name, messages, stream: false }), signal: AbortSignal.timeout(config.modelTimeoutMs), redirect: 'error' });
    if (!response.ok) throw new Error(`模型服务返回 HTTP ${response.status}`);
    const result = await response.json();
    if (typeof result?.choices?.[0]?.message?.content !== 'string') throw new Error('模型没有返回文字内容');
    return result.choices[0].message.content;
  }
  model.models = () => { const modelConfig = loadedModelConfig || {}; return ({ fast: Boolean(modelConfig.name && modelConfig.url && modelConfig.apiKey), thinking: Boolean(modelConfig.thinkingName && modelConfig.url && modelConfig.apiKey), fastName: modelConfig.name || '', thinkingName: modelConfig.thinkingName || '' }); };
  const controller = await createModelController({ directory: config.directory, secretStore, legacyModel: model, config: { inferenceTimeoutMs: config.modelTimeoutMs || 45000, routing: config.routing || config.chatgpt?.routing, ...config.chatgpt } });
  const runtime = await createWorkspaceRuntime({ directory: config.directory, secretStore, model: controller.model, timezone: config.timezone });
  return { ...attachModelController(runtime, controller), adminRequest: createAdminHandler({directory: config.directory, secretStore, controller}) };
}

// 限制输入大小和接收时间，防止无期限保存附件或未完成请求。
export async function readBody(stream, maximum = MODEL_REQUEST_BYTES, allowLarge) {
  const chunks = []; let size = 0;
  const timer = setTimeout(() => stream.destroy(new Error('请求接收超时')), 10000);
  try { for await (const chunk of stream) { size += chunk.length; if (size > maximum) throw new Error('请求内容过大'); chunks.push(chunk); } }
  finally { clearTimeout(timer); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('请求不是有效 JSON'); }
  if (size > MODEL_REQUEST_BYTES && allowLarge && !allowLarge(body)) throw new Error('请求内容过大');
  return body;
}

// 大图片只通过模型入口传给云端，桌面和管理接口使用原来的大小上限。
function isVisionEnvelope(envelope) {
  return envelope?.action === 'chatgpt_complete' && isBoundedVisionRequest(envelope.input);
}

// 只比较等长令牌，不记录令牌内容。
function authorized(value, expected) { const a = Buffer.from(value || ''); const b = Buffer.from(expected || ''); return a.length === b.length && b.length >= 24 && timingSafeEqual(a, b); }

// 运行模式由管理员配置，客户端不能指定任意配置文件或运行目录。
export async function start(config, { runtime: injectedRuntime, workspaceToken = process.env.NAVI_V2_SERVER_TOKEN, modelToken = process.env.NAVI_V2_MODEL_TOKEN, adminToken = process.env.NAVI_V2_ADMIN_TOKEN } = {}) {
  const runtime = injectedRuntime || await createServerRuntime(config);
  if (process.argv.includes('--stdio')) {
    const envelope = await readBody(process.stdin, VISION_REQUEST_BYTES, body => body?.action === 'workspace_v2' && isVisionEnvelope(body.request));
    if (envelope.action !== 'workspace_v2' || !envelope.request) throw new Error('独立工作区请求格式无效');
    process.stdout.write(JSON.stringify(await runtime.request(envelope.request)));
    return;
  }
  if (!['127.0.0.1', '::1'].includes(config.host)) throw new Error('HTTP 服务只允许监听回环地址，请通过独立 HTTPS 代理接入');
  const token = workspaceToken;
  if (!token || token.length < 24) throw new Error('请配置独立服务访问令牌');
  if (!modelToken || modelToken.length < 24 || modelToken === token) throw new Error('模型和桌面入口必须使用不同的专用身份');
  if (!adminToken || adminToken.length < 24 || [token,modelToken].includes(adminToken)) throw new Error('管理入口必须使用单独身份');
  let activeModels = 0;
  let largeModelActive = false;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('cache-control','no-store');
    const modelRequest = req.url === '/model', adminRequest = req.url === '/admin';
    if (req.method !== 'POST' || !['/workspace','/model','/admin'].includes(req.url) || !authorized(req.headers.authorization, `Bearer ${adminRequest ? adminToken : modelRequest ? modelToken : token}`)) { res.writeHead(401); res.end(JSON.stringify({ ok: false, error: '请检查独立服务连接配置' })); return; }
    const declared = Number(req.headers['content-length']);
    const large = modelRequest && declared > MODEL_REQUEST_BYTES && declared <= VISION_REQUEST_BYTES;
    if (large && largeModelActive) { req.resume(); res.writeHead(503); res.end(JSON.stringify({ok:false,error:'图片正在处理，请稍后再试'})); return; }
    if (large) largeModelActive = true;
    try {
      const maximum = large ? VISION_REQUEST_BYTES : MODEL_REQUEST_BYTES;
      if (declared > maximum) { req.resume(); throw new Error('请求内容过大'); }
      const input = await readBody(req, maximum, isVisionEnvelope);
      if (adminRequest) { if (!runtime.adminRequest) throw new Error('管理接口不可用'); res.end(JSON.stringify(await runtime.adminRequest(input))); return; }
      if (modelRequest ? !['chatgpt_complete','chatgpt_status'].includes(input.action) : ['chatgpt_complete','chatgpt_import'].includes(input.action)) { res.writeHead(403); res.end(JSON.stringify({ok:false,error:'当前入口不支持这个操作'})); return; }
      if (modelRequest && input.action === 'chatgpt_complete' && activeModels >= 2) { res.writeHead(503); res.end(JSON.stringify({ok:false,error:'当前正在处理其他请求，请稍后再试'})); return; }
      const counted = modelRequest && input.action === 'chatgpt_complete';
      if (counted) activeModels++;
      try { res.end(JSON.stringify(await runtime.request(input))); } finally { if (counted) activeModels--; }
    } catch { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: '独立工作区请求没有完成，请核对输入或连接状态' })); }
    finally { if (large) largeModelActive = false; }
  });
  server.requestTimeout = 60000;
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(config.port, config.host,resolve); });
  return server;
}

// 导入模块用于测试时不启动服务；命令行启动才读取固定配置。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await start(JSON.parse(await fs.readFile(process.env.NAVI_V2_CONFIG || new URL('./workspace-server.example.json', import.meta.url), 'utf8'))); }
  catch { process.stdout.write(JSON.stringify({ ok: false, error: '独立工作区启动或请求失败，请检查独立配置' })); process.exitCode = 1; }
}
