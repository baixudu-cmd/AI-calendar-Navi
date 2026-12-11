// 将 src 中的业务模块编译一次，供独立应用和微信服务使用。
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = path.join(root, 'dist', 'runtime');
const wechatRuntime = path.join(root, 'server', 'next', 'legacy');
const require = createRequire(import.meta.url);

// 清单列出微信服务加载的业务模块，源文件统一放在 src/。
function sharedModules() {
  const filename = new URL('navi-shared-modules.json', import.meta.url);
  const entries = JSON.parse(readFileSync(filename, 'utf8'));
  const modulePath = /^(?:[a-z0-9][a-z0-9-]*\/)*[a-z0-9][a-z0-9-]*\.js$/u;
  if (!Array.isArray(entries) || !entries.length ||
      entries.some(entry => typeof entry !== 'string' || !modulePath.test(entry)) ||
      new Set(entries).size !== entries.length) {
    throw new Error('Navi 共享模块清单含有无效路径或重复模块。');
  }
  return entries;
}

// 从本次编译清单确认共享模块全部存在，编译失败时不改微信运行目录。
function buildRuntime() {
  const shared = sharedModules();
  const compiler = require.resolve('typescript/bin/tsc');
  const result = spawnSync(process.execPath, [
    compiler, '--project', 'tsconfig.runtime.json', '--listEmittedFiles', '--pretty', 'false',
  ], { cwd: root, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.stderr) process.stderr.write(result.stderr);

  const emitted = new Set();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith('TSFILE: ')) {
      emitted.add(path.resolve(root, line.slice('TSFILE: '.length)));
    } else if (line) {
      console.error(line);
    }
  }
  if (result.status !== 0) {
    throw new Error('Navi 运行文件编译失败。微信服务仍使用上次构建产物。');
  }

  for (const relative of shared) {
    if (!emitted.has(path.join(runtime, relative))) {
      throw new Error('Navi 共享模块未在本次生成：' + relative);
    }
  }
  for (const relative of shared) {
    const source = path.join(runtime, relative);
    const destination = path.join(wechatRuntime, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  copyFileSync(new URL('../config/wechat-clock-policy.json', import.meta.url),
    path.join(wechatRuntime, 'config', 'clock-policy-default.json'));
  console.log('Navi 构建完成，独立应用和微信服务共享 ' + shared.length + ' 个模块。');
}

buildRuntime();
