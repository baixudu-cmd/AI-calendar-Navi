// 把官方二维码内容绘制为本地 PNG，不调用在线二维码服务。
import { createRequire } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import path from 'node:path';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// PNG 片段长度和校验值采用网络字节序。
function chunk(name, data) {
  const type = Buffer.from(name), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([size, type, data, checksum]);
}

// 保留二维码的白边，扫描内容不出现在文件名或元数据中。
export function qrPng(value, pluginDirectory) {
  if (typeof value !== 'string' || value.length > 500_000) throw Error('INVALID_QR');
  if (value.startsWith('data:image/png;base64,')) {
    const image = Buffer.from(value.slice(22), 'base64');
    if (image.length < 32 || !image.subarray(0, 8).equals(signature)) throw Error('INVALID_QR');
    return image;
  }
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || !/^(?:[a-z0-9-]+\.)*weixin\.qq\.com$/.test(url.hostname) || url.username || url.password || url.port || value.length > 1800) throw Error('INVALID_QR');
  const require = createRequire(path.join(pluginDirectory, 'package.json'));
  const Matrix = require('qrcode-terminal/vendor/QRCode');
  const matrix = new Matrix(-1, require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel').M);
  matrix.addData(value);
  matrix.make();
  const scale = 7, margin = 4, count = matrix.getModuleCount(), width = (count + margin * 2) * scale;
  const rows = Buffer.alloc((width + 1) * width, 255);
  for (let y = 0; y < width; y++) {
    const offset = y * (width + 1), row = Math.floor(y / scale) - margin;
    rows[offset] = 0;
    if (row < 0 || row >= count) continue;
    for (let col = 0; col < count; col++) {
      if (matrix.isDark(row, col)) rows.fill(0, offset + 1 + (margin + col) * scale, offset + 1 + (margin + col + 1) * scale);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(width, 4);
  header[8] = 8;
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
