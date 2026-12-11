// 专用微信接收器读取已配对消息的腾讯媒体，地址、密钥和字节都不会提交给日程 API。
import { createDecipheriv } from 'node:crypto';

const CDN_ORIGIN = 'https://novac2c.cdn.weixin.qq.com';

// 下载地址必须是微信 CDN。缺省使用微信协议给出的加密下载参数。
function cdnUrl(full, query) {
  if (full !== undefined) {
    if (typeof full !== 'string' || full.length > 4096) throw Error('WECHAT_MEDIA_ADDRESS_INVALID');
    const actual = new URL(full);
    if (actual.origin !== CDN_ORIGIN || actual.username || actual.password || actual.hash || !actual.pathname.endsWith('/download')) throw Error('WECHAT_MEDIA_ADDRESS_INVALID');
    return actual;
  }
  if (typeof query !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(query)) throw Error('WECHAT_MEDIA_ADDRESS_INVALID');
  const result = new URL('/c2c/download', CDN_ORIGIN);
  result.searchParams.set('encrypted_query_param', query);
  return result;
}

// 微信不同媒体类型传来原始或十六进制编码的 16 字节 AES 密钥。
function rawKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 44) throw Error('WECHAT_MEDIA_KEY_INVALID');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 16) return bytes;
  if (bytes.length === 32 && /^[a-fA-F0-9]{32}$/.test(bytes.toString('ascii'))) return Buffer.from(bytes.toString('ascii'), 'hex');
  throw Error('WECHAT_MEDIA_KEY_INVALID');
}

// 持久队列仅保留一个经校验的来源，不能携带任意其他字段。
export function validWechatMediaSource(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['url', 'key'].includes(key))) return false;
    cdnUrl(value.url);
    if (value.key !== undefined) rawKey(value.key);
    return true;
  } catch { return false; }
}

// 音频需要有微信给出的密钥；图片也可从微信提供的未加密地址读取。
export function wechatMediaSource(item, voice) {
  try {
    const data = voice ? item.voice_item : item.image_item;
    const url = cdnUrl(data?.media?.full_url, data?.media?.encrypt_query_param);
    let key = data?.media?.aes_key;
    if (!voice && typeof data?.aeskey === 'string' && /^[a-fA-F0-9]{32}$/.test(data.aeskey)) key = Buffer.from(data.aeskey, 'hex').toString('base64');
    if (voice || key !== undefined) rawKey(key);
    return { url: url.href, ...(key === undefined ? {} : { key }) };
  } catch { return undefined; }
}

// 不跟随跳转，下载在字节上限内进行，解密后再次核对上限。
export async function downloadWechatMedia(source, { signal, maxBytes, fetchImpl = globalThis.fetch }) {
  if (!validWechatMediaSource(source) || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 10 * 1024 * 1024) throw Error('WECHAT_MEDIA_INVALID');
  const timeout = AbortSignal.timeout(6_000);
  const response = await fetchImpl(cdnUrl(source.url), { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok || !response.body) throw Error('WECHAT_MEDIA_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  const inputLimit = source.key ? maxBytes + 16 : maxBytes;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > inputLimit) throw Error('WECHAT_MEDIA_TOO_LARGE');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = Buffer.concat(chunks);
  if (!source.key) return bytes;
  const decipher = createDecipheriv('aes-128-ecb', rawKey(source.key), null);
  const media = Buffer.concat([decipher.update(bytes), decipher.final()]);
  if (media.length > maxBytes) throw Error('WECHAT_MEDIA_TOO_LARGE');
  return media;
}
