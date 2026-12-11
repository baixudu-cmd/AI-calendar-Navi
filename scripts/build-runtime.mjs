// 将当前 TypeScript 源码预先转为 JavaScript，生产入口不再常驻编译器；供部署脚本调用。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 收集源码，保持目录结构和原有模块引用。
function sources(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    return entry.isDirectory() ? sources(filename) : filename.endsWith('.ts') ? [filename] : [];
  });
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(path.join(root, 'node_modules/.bin/esbuild'), [
  ...sources(path.join(root, 'src')), '--outdir=runtime-js', '--outbase=src',
  '--platform=node', '--format=esm', '--target=node20', '--log-level=warning',
], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error('运行文件编译失败，不能切换生产入口');
console.log('运行文件已生成；源码更新后部署前需重新执行本脚本。');
