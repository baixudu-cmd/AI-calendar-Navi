// 仅连接宿主配置的模型网关，令牌不进入日程模型上下文或终端响应。
export function createHttpCompletion({ url, token, fetchImpl = fetch, timeoutMs = 55000 }) {
  const target = new URL(url);
  if (target.username || target.password || target.search || target.hash || target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(target.hostname))) throw Error('模型网关地址无效');
  if (typeof token !== 'string' || token.length < 24) throw Error('模型网关缺少专用身份');
  target.pathname = target.pathname.replace(/\/$/, '') + '/chat/completions';
  return async (payload, { signal } = {}) => {
    const timeout = AbortSignal.timeout(timeoutMs), abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(target, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: abort, redirect: 'error' });
    if (!response.ok) throw Object.assign(Error('模型服务暂时无法完成请求'), { code: 'MODEL_HTTP_' + response.status });
    const chunks = []; let bytes = 0;
    for await (const chunk of response.body) { bytes += chunk.length; if (bytes > 4 * 1024 * 1024) throw Error('模型结果超过本轮容量'); chunks.push(chunk); }
    const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    const actualModel = response.headers.get('x-navi-actual-model');
    if (actualModel && /^[A-Za-z0-9._:-]{1,160}$/.test(actualModel)) result.actualModel = actualModel;
    return result;
  };
}
