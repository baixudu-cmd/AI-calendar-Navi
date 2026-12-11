// 既有微信通道使用专用HMAC签名提交身份与原文，公开JSON不能自行指定可信发送人。
import { createHmac, timingSafeEqual } from 'node:crypto';

// 来源由可信通道填写，普通文字和已转写语音不能借用图片默认录入授权。
function origin(envelope) {
  const inputMode = envelope.inputMode === undefined ? 'text' : envelope.inputMode, captureRequested = envelope.captureRequested === undefined ? false : envelope.captureRequested;
  if (!['text', 'voice_text', 'image_text'].includes(inputMode) || typeof captureRequested !== 'boolean' || captureRequested && inputMode !== 'image_text') throw Error('微信输入来源无效');
  return { inputMode, captureRequested };
}

// 签名覆盖原文和来源合同，属性排列不改变核对结果。
function canonical(envelope) { const source = origin(envelope); return JSON.stringify([envelope.receivingAccountId, envelope.platformUserId, envelope.messageId, envelope.conversationId || 'default', envelope.text, envelope.timestamp, source.inputMode, source.captureRequested]); }

// 宿主侧签名器只在已验证的微信接收路径中使用，不开放HTTP接口。
export function signWechatEnvelope(envelope, secret) {
  if (typeof secret !== 'string' || secret.length < 24) throw Error('微信通道签名身份无效');
  const source = origin(envelope);
  return { ...envelope, ...source, signature: createHmac('sha256', secret).update(canonical(envelope)).digest('hex') };
}

// 每个接收账号有独立密钥，允许稳定消息重投但不能替换正文或发送人。
export function createWechatVerifier({ secrets, clock = Date.now, maxAgeMs = 300000 }) {
  if (typeof secrets !== 'function' || typeof clock !== 'function' || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > 86400000) throw Error('微信核验配置无效');
  return async envelope => {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || ![Object.prototype, null].includes(Object.getPrototypeOf(envelope)) || Object.keys(envelope).some(key => !['receivingAccountId', 'platformUserId', 'messageId', 'conversationId', 'text', 'timestamp', 'signature', 'inputMode', 'captureRequested'].includes(key))) throw Error('微信报文无效');
    origin(envelope);
    for (const field of ['receivingAccountId', 'platformUserId', 'messageId', ...(envelope.conversationId !== undefined ? ['conversationId'] : [])]) if (typeof envelope[field] !== 'string' || !envelope[field].trim() || envelope[field].length > 200 || /[\x00-\x1f\x7f]/.test(envelope[field])) throw Error('微信身份字段无效');
    if (typeof envelope.text !== 'string' || [...envelope.text].length > 2000 || !Number.isSafeInteger(envelope.timestamp) || Math.abs(clock() - envelope.timestamp) > maxAgeMs || typeof envelope.signature !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.signature)) throw Error('微信报文内容或时效无效');
    const secret = await secrets(envelope.receivingAccountId);
    if (typeof secret !== 'string' || secret.length < 24) throw Error('微信通道未登记');
    const expected = createHmac('sha256', secret).update(canonical(envelope)).digest(), actual = Buffer.from(envelope.signature, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Error('微信报文未通过核对');
    return { provider: 'wechat', receivingAccountId: envelope.receivingAccountId, platformUserId: envelope.platformUserId };
  };
}
