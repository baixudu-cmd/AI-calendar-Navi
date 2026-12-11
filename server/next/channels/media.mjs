// 可信微信媒体先在本机读取文字，再交给唯一日程模型；原始路径与媒体文件不进入API。
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { parse } from 'dotenv';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const READ_FAILED = '图片文字没有读出来。请换一张清晰截图，或把日程内容发成文字；这次没有修改日历。';
const PATH_FAILED = '我无法读取这张图片。请重新发送图片，或把日程内容发成文字；这次没有修改日历。';
const TOO_LONG = '图片和附带文字超过2000字，请分成几条发送；这次没有修改日历。';
const VOICE_FAILED = '我没有收到这条语音的转写文字。请重发语音或改发文字；这次没有安排日程。';
const UNSUPPORTED = '我暂时无法读取这条附件。请把要安排的内容发成文字；这次没有新增或修改日程。';

// 这里仅识别通道类型和占位符，不判断用户的日程意图。
function mediaKind(type) {
  if (typeof type !== 'string') return undefined;
  if (/^(?:image(?:\/[^\s]+)?|photo)$/i.test(type)) return 'image';
  if (/^(?:audio(?:\/[^\s]+)?|voice(?:\/[^\s]+)?)$/i.test(type)) return 'voice';
  return undefined;
}

// 有真实转写时直接沿用原话，语音占位符不能充当日程内容。
export function resolveExistingVoiceTranscript(input) {
  if (mediaKind(input.mediaType) !== 'voice') return undefined;
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || /^(?:\[\s*(?:语音(?:消息)?|音频(?:消息)?|voice(?: message)?|audio)\s*\]|<\s*(?:voice|audio)\s*>|语音(?:消息)?|音频(?:消息)?|voice(?: message)?|audio)$/i.test(text)) return { ok: false, reply: VOICE_FAILED };
  return [...text].length <= 2000 ? { ok: true, text, inputMode: 'voice_text', captureRequested: false } : { ok: false, reply: TOO_LONG };
}

// 目录和文件都拒绝软链接，允许目录内的普通图片，不接受URL和相对路径。
async function realPath(value, directory = false) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)) throw Error('媒体路径无效');
  const normalized = path.resolve(value), actual = await fs.realpath(normalized);
  if (actual !== normalized) throw Error('媒体路径不能经过软链接');
  const info = await fs.lstat(actual);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw Error('媒体文件类型无效');
  return { path: actual, info };
}

// 文件头决定快照后缀，伪装成图片的脚本和普通文本不会交给OCR。
function imageExtension(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return '.png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (/^GIF8[79]a/.test(buffer.subarray(0, 6).toString('ascii'))) return '.gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buffer.subarray(0, 2).toString('ascii') === 'BM') return '.bmp';
  if (['49492a00', '4d4d002a'].includes(buffer.subarray(0, 4).toString('hex'))) return '.tiff';
  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp' && /^(?:heic|heix|hevc|hevx|mif1|msf1|avif)$/.test(buffer.subarray(8, 12).toString('ascii'))) return '.heic';
  throw Error('文件不属于支持的图片类型');
}

// 从已打开的普通文件复制有界快照，避免检查后原路径被替换成其他文件。
async function snapshotImage(filename, roots, maxBytes) {
  const source = await realPath(filename);
  if (!roots.some(root => { const relative = path.relative(root, source.path); return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); }) || source.info.size < 1 || source.info.size > maxBytes) throw Error('图片不在允许范围');
  const handle = await fs.open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let directory, snapshot;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== source.info.dev || opened.ino !== source.info.ino || opened.size > maxBytes) throw Error('图片读取期间发生变化');
    const chunks = []; let bytes = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(65536, maxBytes + 1 - bytes)), read = await handle.read(chunk);
      if (!read.bytesRead) break;
      bytes += read.bytesRead; if (bytes > maxBytes) throw Error('图片超过容量'); chunks.push(chunk.subarray(0, read.bytesRead));
    }
    const after = await handle.stat();
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || bytes !== opened.size) throw Error('图片读取期间发生变化');
    const buffer = Buffer.concat(chunks), extension = imageExtension(buffer);
    directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'navi-next-ocr-'));
    snapshot = path.join(directory, 'input' + extension);
    await fs.writeFile(snapshot, buffer, { mode: 0o600, flag: 'wx' });
    return { path: snapshot, async close() { await fs.unlink(snapshot); await fs.rmdir(directory); } };
  } catch (error) {
    // 清理范围只包含本次随机目录和本次创建的图片，不递归删除其他文件。
    if (snapshot) try { await fs.unlink(snapshot); } catch {}
    if (directory) try { await fs.rmdir(directory); } catch {}
    throw error;
  } finally { await handle.close(); }
}

// 只把IMAGE_CAPTURE配置交给旧OCR工厂，其他模型和日历凭据不会随环境透传。
async function imageEnvironment(filename) {
  const checked = await realPath(filename), handle = await fs.open(checked.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.mode & 0o077 || info.size > 1024 * 1024) throw Error('图片读取配置权限无效');
    const env = parse(new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()));
    return Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('IMAGE_CAPTURE_')));
  } finally { await handle.close(); }
}

// OCR只提取sourceText；旧结构化结果是否成功不会限制新模型继续理解和补问。
export async function createTrustedMediaResolver({ legacyDirectory, envFile, mediaDirectories, maxImageBytes = MAX_IMAGE_BYTES, imageModule }) {
  if (!path.isAbsolute(legacyDirectory || '') || !Array.isArray(mediaDirectories) || !mediaDirectories.length || mediaDirectories.length > 32 || !Number.isSafeInteger(maxImageBytes) || maxImageBytes < 1 || maxImageBytes > 32 * 1024 * 1024) throw Error('媒体读取配置无效');
  const roots = await Promise.all(mediaDirectories.map(async directory => (await realPath(directory, true)).path));
  const env = await imageEnvironment(envFile);
  const module = imageModule || await import(pathToFileURL(path.join(legacyDirectory, 'image-capture/index.js')).href);
  const parser = module.createImageDraftParserFromEnv(env);
  return async input => {
    const transcript = resolveExistingVoiceTranscript(input);
    if (transcript) return transcript;
    if (mediaKind(input.mediaType) !== 'image') return { ok: false, reply: UNSUPPORTED };
    if (typeof parser !== 'function') return { ok: false, reply: READ_FAILED };
    let snapshot;
    try { snapshot = await snapshotImage(input.mediaPath, roots, maxImageBytes); }
    catch { return { ok: false, reply: PATH_FAILED }; }
    try {
      if (input.signal?.aborted) return { ok: false, reply: READ_FAILED };
      const parsed = await parser({ path: snapshot.path, type: input.mediaType });
      if (typeof parsed?.sourceText !== 'string' || !parsed.sourceText.trim()) return { ok: false, reply: READ_FAILED };
      const ocr = parsed.sourceText.trim();
      if ([...ocr].length > 2000) return { ok: false, reply: TOO_LONG };
      const rawCaption = typeof input.text === 'string' ? input.text.trim() : '';
      const caption = /^(?:\[\s*(?:图片|图像|照片|image|photo)\s*\]|图片|图像|照片|image|photo)$/i.test(rawCaption) ? '' : rawCaption;
      const text = caption ? caption + '\n' + ocr : ocr;
      return [...text].length <= 2000 ? { ok: true, text, inputMode: 'image_text', captureRequested: !caption } : { ok: false, reply: TOO_LONG };
    } catch { return { ok: false, reply: READ_FAILED }; }
    finally { await snapshot.close(); }
  };
}
