// 微信识图和内部模型传输共用的大小上限。普通请求仍有单独的旧上限。
export const MODEL_REQUEST_BYTES = 1024 * 1024;
export const MAX_IMAGE_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_INLINE_IMAGE_CHARS = 4 * Math.ceil(MAX_IMAGE_UPLOAD_BYTES / 3) + 64;
export const VISION_REQUEST_BYTES = 3 * 1024 * 1024;

// 只为内联的单张图片计算大小，不下载 URL、解码图片或接受额外内容。
function inlineImageIsBounded(url) {
  if (typeof url !== 'string' || url.length > MAX_INLINE_IMAGE_CHARS) return false;
  const offset = url.indexOf(',');
  if (offset < 0 || !/^data:image\/(?:jpeg|png);base64$/u.test(url.slice(0, offset))) return false;
  const size = url.length - offset - 1;
  const paddings = url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0;
  return size > 0 && size % 4 === 0 && size / 4 * 3 - paddings <= MAX_IMAGE_UPLOAD_BYTES &&
    /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/u.test(url);
}

// 只有无工具、单份图像和少量附言的识图请求可以走较大的传输上限。
export function isBoundedVisionRequest(input) {
  if (!input || input.tools !== undefined || !Array.isArray(input.messages) || input.messages.length > 2) return false;
  let images = 0, textBytes = 0;
  for (const message of input.messages) {
    if (!['system', 'developer', 'user'].includes(message?.role)) return false;
    if (typeof message.content === 'string') {
      textBytes += Buffer.byteLength(message.content);
      continue;
    }
    if (message.role !== 'user' || !Array.isArray(message.content) || message.content.length > 2) return false;
    for (const part of message.content) {
      if (['text', 'input_text'].includes(part?.type) && typeof part.text === 'string') {
        textBytes += Buffer.byteLength(part.text);
        continue;
      }
      const url = part?.type === 'image_url' ? part.image_url?.url : part?.type === 'input_image' ? part.image_url : undefined;
      if (++images !== 1 || !inlineImageIsBounded(url)) return false;
    }
  }
  return images === 1 && textBytes <= 16 * 1024;
}
