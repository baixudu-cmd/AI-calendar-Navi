// 将现有客户端的默认生成参数适配到 ChatGPT 套餐接口，仅处理配置指定的服务器回环地址。
import fs from 'node:fs';

// 其他服务的请求保持原样，工具定义、历史、认证头和消息正文不会被改写。
export function createGatewayFetch({ gatewayUrl, omittedParameters = ['max_tokens', 'max_completion_tokens', 'temperature'], fetchImpl = globalThis.fetch }) {
  const target = new URL(gatewayUrl);
  if (!['127.0.0.1', '[::1]'].includes(target.hostname) || target.protocol !== 'http:' || target.username || target.password) throw new Error('模型适配器只允许配置回环地址');
  const allowed = new Set(['max_tokens', 'max_completion_tokens', 'temperature']);
  if (!Array.isArray(omittedParameters) || omittedParameters.some(key => !allowed.has(key))) throw new Error('模型适配参数配置无效');
  // 只撤除接口不支持的生成默认项，不重试请求，不替换实际模型或工具结果。
  return async function gatewayFetch(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = init?.method || (input instanceof Request ? input.method : 'GET');
    if (url.origin !== target.origin || url.pathname !== target.pathname.replace(/\/$/, '') + '/chat/completions' || method.toUpperCase() !== 'POST') return fetchImpl(input, init);
    const request = new Request(input, init);
    let value;
    try { value = JSON.parse(await request.clone().text()); }
    catch { throw new Error('统一模型请求需要有效 JSON'); }
    for (const key of omittedParameters) delete value[key];
    const headers = new Headers(request.headers); headers.delete('content-length');
    return fetchImpl(new Request(request, { body: JSON.stringify(value), headers }));
  };
}

// 管理员在服务环境中显式启用；套餐接口不支持温度或输出token上限，业务仍检查完整完成与返回大小。
if (process.env.NAVI_MODEL_GATEWAY_CONFIG) {
  const config = JSON.parse(fs.readFileSync(process.env.NAVI_MODEL_GATEWAY_CONFIG, 'utf8'));
  globalThis.fetch = createGatewayFetch({ gatewayUrl: `http://${config.host}:${config.port}/v1`, omittedParameters: config.omittedParameters });
}
