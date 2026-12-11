// 本地仅做文件转码和尺寸限制，文字和语音识别在云端完成。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

export const MAX_IMAGE_OUTPUT_BYTES = 600 * 1024;
export const MAX_AUDIO_DURATION_MS = 60_000;
const WAV_RATE = 16_000;
const MAX_PCM_BYTES = WAV_RATE * 2 * MAX_AUDIO_DURATION_MS / 1000;
const MAX_SILK_BYTES = 512 * 1024;
const IMAGE_EDGE = 1440;

// 已经足够小的普通 JPEG 可以直接上传。存在个人照片元数据时仍先转码清除。
function smallJpeg(buffer) {
  if (buffer.length < 16 || buffer.length > MAX_IMAGE_OUTPUT_BYTES || buffer.readUInt16BE(0) !== 0xffd8) return false;
  let bounded = false;
  for (let offset = 2; offset + 4 <= buffer.length;) {
    if (buffer[offset++] !== 0xff) return false;
    while (buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset++];
    if (marker === 0xda) return bounded && buffer.readUInt16BE(buffer.length - 2) === 0xffd9;
    if (marker >= 0xe1 && marker <= 0xef || marker === 0xfe || offset + 2 > buffer.length) return false;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) return false;
    if (marker === 0xc0 || marker === 0xc2) {
      if (length < 8) return false;
      const height = buffer.readUInt16BE(offset + 3), width = buffer.readUInt16BE(offset + 5);
      bounded = width > 0 && width <= IMAGE_EDGE && height > 0 && height <= IMAGE_EDGE;
      if (!bounded) return false;
    }
    offset += length;
  }
  return false;
}

// 只运行固定程序和固定参数，stdin 传媒体，stdout 超限或取消时终止。
function runCodec(binary, args, buffer, signal, limit) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(Error('媒体处理已停止'));
    const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'ignore'], env: { LANG: 'C' } });
    const chunks = [];
    let size = 0, stopped = false;
    const stop = () => { stopped = true; child.kill('SIGKILL'); };
    const timeout = setTimeout(stop, 4_000);
    signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    child.once('error', stop);
    child.stdout.on('data', data => {
      if (stopped) return;
      size += data.length;
      if (size > limit) stop();
      else chunks.push(data);
    });
    child.once('close', code => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      if (code !== 0 || stopped || !size) reject(Error('媒体转码失败'));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(buffer);
  });
}

// 云端转写接收标准 WAV，把 FIFO 输出的有界 PCM 补上标准文件头。
function wrapWav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(WAV_RATE, 24); header.writeUInt32LE(WAV_RATE * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// 接受已经由微信 SDK 转过码的有界 PCM WAV，避免重复运行本地转码。
function boundedWav(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return false;
  const end = buffer.readUInt32LE(4) + 8;
  if (end !== buffer.length) return false;
  let bytesPerSecond, dataBytes = 0;
  for (let offset = 12; offset + 8 <= end;) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4), start = offset + 8;
    if (start + size > end) return false;
    if (type === 'fmt ' && size >= 16 && buffer.readUInt16LE(start) === 1) {
      const channels = buffer.readUInt16LE(start + 2), rate = buffer.readUInt32LE(start + 4), bits = buffer.readUInt16LE(start + 14);
      const frameBytes = channels * bits / 8;
      if (channels < 1 || channels > 2 || rate < 8000 || rate > 48000 || ![8, 16, 24, 32].includes(bits) ||
        buffer.readUInt16LE(start + 12) !== frameBytes || buffer.readUInt32LE(start + 8) !== rate * frameBytes) return false;
      bytesPerSecond = rate * frameBytes;
    }
    if (type === 'data') dataBytes += size;
    offset = start + size + (size % 2);
  }
  return Number.isInteger(bytesPerSecond) && bytesPerSecond >= 8000 && dataBytes > 0 && dataBytes <= bytesPerSecond * MAX_AUDIO_DURATION_MS / 1000;
}

// 只给确实采用 SILK 的附件启动 SDK 解码；独立线程受超时和原始文件大小约束。
async function decodeSilk(buffer, modulePath, signal) {
  if (!modulePath || buffer.length > MAX_SILK_BYTES) throw Error('SILK 解码不可用');
  signal.throwIfAborted();
  const worker = new Worker(new URL('./media-silk-worker.mjs', import.meta.url), {
    workerData: { modulePath, buffer }, stdout: true, stderr: true, env: { OPENCLAW_LOG_LEVEL: 'FATAL' },
    resourceLimits: { maxOldGenerationSizeMb: 32 },
  });
  worker.stdout.resume(); worker.stderr.resume();
  let stop;
  const timeout = setTimeout(() => stop?.(), 4_000);
  try {
    const result = await new Promise((resolve, reject) => {
      stop = () => reject(Error('语音解码超时'));
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(Error('语音解码未完成')));
      signal.addEventListener('abort', stop, { once: true });
    });
    const wav = result && Buffer.from(result);
    if (!wav || !boundedWav(wav)) throw Error('语音解码结果无效');
    return wav;
  } finally { clearTimeout(timeout); if (stop) signal.removeEventListener('abort', stop); await worker.terminate(); }
}

// 固定命令参数限制解码大小，图片不放大，音频最长 60 秒。
export function createMediaCodec(binary, silkModule) {
  if (binary !== undefined && (!path.isAbsolute(binary) || /[\x00-\x1f\x7f]/.test(binary))) throw Error('媒体转码工具配置无效');
  const flags = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1', '-filter_threads', '1', '-protocol_whitelist', 'pipe', '-max_alloc', '50331648'];
  return {
    async image(buffer, signal) {
      signal.throwIfAborted();
      if (smallJpeg(buffer)) return buffer;
      if (!binary) throw Error('图片缩放工具不可用');
      return runCodec(binary, [...flags, '-max_pixels', '13000000', '-i', 'pipe:0', '-vf',
        `scale=w='min(${IMAGE_EDGE},iw)':h='min(${IMAGE_EDGE},ih)':force_original_aspect_ratio=decrease`,
        '-frames:v', '1', '-an', '-sn', '-dn', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-threads:v', '1', '-q:v', '4', 'pipe:1'], buffer, signal, MAX_IMAGE_OUTPUT_BYTES);
    },
    async voice(buffer, signal) {
      signal.throwIfAborted();
      if (boundedWav(buffer)) return buffer;
      const tagOffset = buffer[0] === 2 ? 1 : 0;
      if (buffer.toString('ascii', tagOffset, tagOffset + 9) === '#!SILK_V3') return decodeSilk(buffer, silkModule, signal);
      if (!binary) throw Error('语音转码工具不可用');
      const pcm = await runCodec(binary, [...flags, '-i', 'pipe:0', '-vn', '-sn', '-dn', '-t', '61', '-ac', '1',
        '-ar', String(WAV_RATE), '-f', 's16le', 'pipe:1'], buffer, signal, MAX_PCM_BYTES);
      return wrapWav(pcm);
    },
  };
}
