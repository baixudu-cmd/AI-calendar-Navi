// 只校验微信语音并在需要时解码 SILK，语音识别由云端完成。
import { Worker } from 'node:worker_threads';

export const MAX_AUDIO_DURATION_MS = 60_000;
const MAX_SILK_BYTES = 512 * 1024;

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

// 已经是 WAV 时直接使用，SILK 才调用微信模块；其他格式交回用户。
export function createMediaCodec(silkModule) {
  return {
    async voice(buffer, signal) {
      signal.throwIfAborted();
      if (boundedWav(buffer)) return buffer;
      const tagOffset = buffer[0] === 2 ? 1 : 0;
      if (buffer.toString('ascii', tagOffset, tagOffset + 9) === '#!SILK_V3') return decodeSilk(buffer, silkModule, signal);
      throw Error('只接受一分钟以内的微信 WAV 或 SILK 录音');
    },
  };
}
