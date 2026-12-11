// Linux本机OCR只调用已安装的Tesseract，stdout输出UTF-8原文，不连接模型或日历。
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

// 错误只保留固定分类和退出码，图片路径、OCR正文和底层异常不进入日志。
function failure(code, exitCode) { return Object.assign(Error('本机图片文字识别没有完成'), { code, ...(Number.isInteger(exitCode) ? { exitCode } : {}) }); }

// 二进制与语言均由受控命令配置，不接受URL、相对路径或用户正文中的选项。
async function checkedOptions(options) {
  const { binary, tessdataDirectory, languages, imagePath, timeoutMs = 25000, maxOutputBytes = 98304, pageSegmentation = 3 } = options;
  if (![binary, tessdataDirectory, imagePath].every(value => typeof value === 'string' && path.isAbsolute(value) && !/[\x00-\x1f]/.test(value)) || typeof languages !== 'string' || !/^[a-z][a-z0-9_]{0,31}(?:\+[a-z][a-z0-9_]{0,31}){0,7}$/.test(languages) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 28000 || !Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 1024 * 1024 || ![3, 6].includes(pageSegmentation)) throw failure('OCR_CONFIGURATION_INVALID');
  try {
    if (!(await fs.stat(binary)).isFile() || !(await fs.stat(tessdataDirectory)).isDirectory()) throw Error();
    await fs.access(binary, constants.X_OK);
    for (const language of languages.split('+')) { const file = path.join(tessdataDirectory, language + '.traineddata'); if (!(await fs.stat(file)).isFile()) throw Error(); await fs.access(file, constants.R_OK); }
  } catch { throw failure('OCR_INSTALLATION_UNAVAILABLE'); }
  try { const info = await fs.lstat(imagePath); if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 10 * 1024 * 1024) throw Error(); }
  catch { throw failure('OCR_IMAGE_UNAVAILABLE'); }
  return { binary, tessdataDirectory, languages, imagePath, timeoutMs, maxOutputBytes, pageSegmentation };
}

// 子进程环境只含语言环境和线程上限，宿主模型及日历凭据不会继承给OCR。
export async function runTesseractOcr(options, { spawnImpl = spawn } = {}) {
  const config = await checkedOptions(options);
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnImpl(config.binary, [config.imagePath, 'stdout', '--tessdata-dir', config.tessdataDirectory, '-l', config.languages, '--psm', String(config.pageSegmentation)], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', OMP_THREAD_LIMIT: '1' } }); }
    catch { reject(failure('OCR_PROCESS_START_FAILED')); return; }
    const chunks = []; let bytes = 0, errorBytes = 0, stopped, hardKill, done = false;
    // 越界或超时先停止进程，必要时强制结束，不留下后台OCR继续占用资源。
    const stop = code => {
      if (stopped || done) return;
      stopped = failure(code); child.kill('SIGTERM');
      hardKill = setTimeout(() => child.kill('SIGKILL'), 500); hardKill.unref();
    };
    const timer = setTimeout(() => stop('OCR_TIMEOUT'), config.timeoutMs);
    // 成功和失败都清理定时器，调用方只收到一次结果。
    const finish = error => { if (done) return false; done = true; clearTimeout(timer); clearTimeout(hardKill); if (error) reject(error); return true; };
    child.once('error', () => finish(failure('OCR_PROCESS_START_FAILED')));
    child.stdout.on('error', () => stop('OCR_OUTPUT_READ_FAILED'));
    child.stderr.on('error', () => stop('OCR_ERROR_READ_FAILED'));
    child.stdout.on('data', chunk => { if (stopped) return; const value = Buffer.from(chunk); bytes += value.length; if (bytes > config.maxOutputBytes) stop('OCR_OUTPUT_LIMIT'); else chunks.push(value); });
    child.stderr.on('data', chunk => { errorBytes += Buffer.byteLength(chunk); if (errorBytes > 8192) stop('OCR_ERROR_OUTPUT_LIMIT'); });
    child.once('close', (exitCode, signal) => {
      if (stopped) { finish(stopped); return; }
      if (exitCode !== 0 || signal) { finish(failure('OCR_PROCESS_EXIT_FAILED', exitCode)); return; }
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).trim(); }
      catch { finish(failure('OCR_INVALID_UTF8')); return; }
      if (!text) { finish(failure('OCR_EMPTY_TEXT')); return; }
      if (finish()) resolve(text);
    });
  });
}

// 旧ImageDraftParser把图片路径追加在命令末尾，CLI因此只保留一个末尾位置参数。
export function parseOcrArguments(args) {
  const names = { '--binary': 'binary', '--tessdata': 'tessdataDirectory', '--languages': 'languages', '--timeout-ms': 'timeoutMs', '--max-output-bytes': 'maxOutputBytes', '--psm': 'pageSegmentation' }, options = {};
  let index = 0;
  while (index < args.length - 1) {
    const field = names[args[index]], value = args[index + 1];
    if (!field || value === undefined || Object.hasOwn(options, field)) throw failure('OCR_ARGUMENTS_INVALID');
    if (['timeoutMs', 'maxOutputBytes', 'pageSegmentation'].includes(field)) { if (!/^\d+$/.test(value)) throw failure('OCR_ARGUMENTS_INVALID'); options[field] = Number(value); }
    else options[field] = value;
    index += 2;
  }
  if (index !== args.length - 1 || !args[index] || !options.binary || !options.tessdataDirectory || !options.languages) throw failure('OCR_ARGUMENTS_INVALID');
  return { ...options, imagePath: args[index] };
}

// 成功只输出文字，失败仅输出固定错误分类，供旧OCR边界给用户明确提示。
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { process.stdout.write(await runTesseractOcr(parseOcrArguments(process.argv.slice(2))) + '\n'); }
  catch (error) { process.stderr.write(JSON.stringify({ code: /^[A-Z_0-9]{1,80}$/.test(error.code) ? error.code : 'OCR_FAILED', ...(Number.isInteger(error.exitCode) ? { exitCode: error.exitCode } : {}) }) + '\n'); process.exitCode = 1; }
}
