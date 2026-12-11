// 直接发送 JPEG、PNG 的像素内容，限制网关请求体并移除附带的照片元数据。
import { MAX_IMAGE_UPLOAD_BYTES } from '../../model-image-request.mjs';
export { MAX_IMAGE_UPLOAD_BYTES } from '../../model-image-request.mjs';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_PIXEL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS']);

// 只根据图片头核对尺寸。Navi 不解压原图，也不在服务器上缩放像素。
function validDimensions(width, height) {
  return width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 13_000_000;
}

// 原样保留像素块及其 CRC。动画、重复文件头和截断的图片交回用户重发。
function pngPixels(buffer) {
  if (buffer.length < 45 || buffer.toString('ascii', 12, 16) !== 'IHDR' || buffer.readUInt32BE(8) !== 13 ||
    !validDimensions(buffer.readUInt32BE(16), buffer.readUInt32BE(20))) return;
  const pieces = [PNG_SIGNATURE];
  let hasPixels = false;
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const bytes = buffer.readUInt32BE(offset), end = offset + 12 + bytes;
    const part = buffer.toString('ascii', offset + 4, offset + 8);
    if (end > buffer.length || part === 'IHDR' && offset !== 8 || ['acTL', 'fcTL', 'fdAT'].includes(part)) return;
    if (!PNG_PIXEL_CHUNKS.has(part) && /^[A-Z]/u.test(part)) return;
    if (PNG_PIXEL_CHUNKS.has(part)) pieces.push(buffer.subarray(offset, end));
    if (part === 'IDAT') hasPixels = true;
    if (part === 'IEND') return hasPixels && bytes === 0 && end === buffer.length ? Buffer.concat(pieces) : undefined;
    offset = end;
  }
}

// 跳过 JPEG 扫描数据中的转义和重启标记，继续检查后续各段。
function jpegScanEnd(buffer, start) {
  for (let offset = start; offset < buffer.length; offset++) {
    if (buffer[offset] !== 0xff) continue;
    let next = offset + 1;
    while (buffer[next] === 0xff) next++;
    const marker = buffer[next];
    if (marker !== 0 && !(marker >= 0xd0 && marker <= 0xd7)) return offset;
    offset = next;
  }
  return buffer.length;
}

// 复用原 JPEG 帧和压缩数据，移除 EXIF、评论等应用段。
function jpegPixels(buffer) {
  const pieces = [buffer.subarray(0, 2)];
  let hasFrame = false, hasScan = false;
  for (let offset = 2; offset + 2 <= buffer.length;) {
    const start = offset;
    if (buffer[offset++] !== 0xff) return;
    while (buffer[offset] === 0xff) offset++;
    const marker = buffer[offset++];
    if (marker === 0xd9) return hasFrame && hasScan
      ? Buffer.concat([...pieces, buffer.subarray(start, offset)]) : undefined;
    if (offset + 2 > buffer.length) return;
    const length = buffer.readUInt16BE(offset);
    let end = offset + length;
    if (length < 2 || end > buffer.length) return;
    if (marker === 0xc0 || marker === 0xc2) {
      if (hasFrame || length < 8 || !validDimensions(buffer.readUInt16BE(offset + 5), buffer.readUInt16BE(offset + 3))) return;
      hasFrame = true;
    }
    if (marker === 0xda) {
      if (!hasFrame) return;
      hasScan = true;
      end = jpegScanEnd(buffer, end);
    }
    if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) pieces.push(buffer.subarray(start, end));
    offset = end;
  }
}

// 云端只接受 Navi 核对过的本地图片字节，类型由文件内容决定。
export function prepareCloudImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || buffer.length > MAX_IMAGE_UPLOAD_BYTES) return;
  const png = buffer.subarray(0, 8).equals(PNG_SIGNATURE);
  const bytes = png ? pngPixels(buffer) : buffer.readUInt16BE(0) === 0xffd8 ? jpegPixels(buffer) : undefined;
  if (bytes) return { bytes, mimeType: png ? 'image/png' : 'image/jpeg' };
}
