// 独立管理员HTTPS接收端只接收分类告警；接收方必须返回同一投递编号的明确回执。
import { boundedJson } from './private-state.mjs';
import { OperationError, fields, readPrivateJson } from './contracts.mjs';
// 生产仅HTTPS，测试只能显式允许回环HTTP；重定向、URL凭据及查询字符串均拒绝。
export function receiverAddress(value, { development = false } = {}) { let url; try {
    url = new URL(value);
}
catch {
    throw new OperationError('INVALID_ADMIN_RECEIVER');
} if (url.username || url.password || url.search || url.hash || url.protocol !== 'https:' && !(development && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new OperationError('INVALID_ADMIN_RECEIVER'); return url.href; }
// 秘密仅在宿主内存读取，错误不包含地址、令牌或接收方正文。
export async function createAdminReceiver(filename, { fetch: request = fetch, development = false } = {}) { const config = await readPrivateJson(filename); fields(config, ['url', 'token', 'timeoutMs']); const url = receiverAddress(config.url, { development }), timeoutMs = config.timeoutMs ?? 10000; if (typeof config.token !== 'string' || !/^[\x21-\x7e]{20,4096}$/.test(config.token) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000)
    throw new OperationError('INVALID_ADMIN_RECEIVER'); return async (message) => { try {
    const response = await request(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json', 'idempotency-key': message.deliveryId }, body: JSON.stringify({ version: 1, ...message }) });
    if (!response.ok)
        return { outcome: 'unknown' };
    const ack = await boundedJson(response);
    if (ack.deliveryId !== message.deliveryId || Object.keys(ack).some(key => !['deliveryId', 'accepted'].includes(key)) || typeof ack.accepted !== 'boolean')
        return { outcome: 'unknown' };
    return { deliveryId: ack.deliveryId, outcome: ack.accepted ? 'delivered' : 'not_delivered' };
}
catch {
    return { outcome: 'unknown' };
} }; }
