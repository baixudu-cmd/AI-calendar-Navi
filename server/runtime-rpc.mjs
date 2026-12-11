// SSH 和模型网关只向固定回环常驻服务转发请求，不再为每次请求打开账户文件或持有工作区锁。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBoundedVisionRequest, MODEL_REQUEST_BYTES, VISION_REQUEST_BYTES } from './model-image-request.mjs';

// 地址和身份由管理员配置，调用方只能提交业务内容，不能指定服务器或路径。
export function createRuntimeInvoker(config, { fetchImpl = fetch } = {}) {
  const url = new URL(config.url);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash || !['/workspace', '/model', '/admin'].includes(url.pathname)) throw new Error('常驻服务地址必须是固定回环入口');
  if (typeof config.token !== 'string' || config.token.length < 24) throw new Error('常驻服务缺少专用身份');
  return async (action, input = {}) => {
    const body = JSON.stringify({ action, input });
    const maximum = url.pathname === '/model' && action === 'chatgpt_complete' && isBoundedVisionRequest(input)
      ? VISION_REQUEST_BYTES : MODEL_REQUEST_BYTES;
    if (Buffer.byteLength(body) > maximum) throw new Error('请求内容超过限制');
    const response = await fetchImpl(url, { method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(50000) });
    if (!response.ok) throw new Error('常驻服务暂时无法处理请求');
    const chunks = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > 4 * 1024 * 1024) throw new Error('服务回复超过限制'); chunks.push(chunk); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
}

// 固定 SSH 命令只解析一个有大小限制的信封，不接受任意命令或模型底层调用。
export async function proxyStdio(config, input, output) {
  const chunks = []; let size = 0;
  for await (const chunk of input) { size += chunk.length; if (size > MODEL_REQUEST_BYTES) throw new Error('请求过大'); chunks.push(chunk); }
  const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (envelope.action !== 'workspace_v2' || !envelope.request || typeof envelope.request.action !== 'string') throw new Error('业务信封无效');
  const request = envelope.request;
  if (['chatgpt_complete', 'chatgpt_import'].includes(request.action)) throw new Error('桌面入口不能调用底层模型或导入授权');
  const invoke = createRuntimeInvoker(config);
  output.write(JSON.stringify(await invoke(request.action, request.input || {})));
}

// 配置文件只在服务器存在，桌面安装包不包含服务访问令牌。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await proxyStdio(JSON.parse(await fs.readFile(process.env.NAVI_V2_RPC_CONFIG, 'utf8')), process.stdin, process.stdout); }
  catch { process.stdout.write(JSON.stringify({ ok: false, reply: '服务暂时无法处理请求，请稍后同步查看结果。' })); process.exitCode = 1; }
}
