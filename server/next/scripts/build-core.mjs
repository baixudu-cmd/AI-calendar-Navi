// 把明确指定的旧业务源码编译到候选目录，不修改原源码或运行时配置。
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 构建只接受源码目录，不读取原环境或业务状态。
export async function buildCore({ source, output }) {
  if (!path.isAbsolute(source || '') || !path.isAbsolute(output || '')) throw Error('构建需要绝对源码与输出路径');
  const realSource = await fs.realpath(source);
  const config = path.join(realSource, 'tsconfig.runtime.json');
  const compiler = path.join(realSource, 'node_modules/typescript/bin/tsc');
  if (output === realSource || output.startsWith(realSource + path.sep)) throw Error('候选输出不能覆盖维护源码目录');
  await fs.access(config); await fs.access(compiler);
  await fs.mkdir(output, { recursive: true });
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [compiler, '-p', config, '--outDir', output], { cwd: realSource, stdio: 'inherit' });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(Error('业务源码构建失败')));
  });
  await fs.writeFile(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }) + '\n', 'utf8');
  return { source: realSource, output };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const source = process.argv[2];
    if (!path.isAbsolute(source || '')) throw Error('构建需要绝对源码路径');
    // 每次默认生成独立候选目录，保留服务当前使用的业务代码。
    const output = process.argv[3] ? path.resolve(process.argv[3]) : await fs.mkdtemp(path.join(tmpdir(), 'navi-core-'));
    console.log(JSON.stringify(await buildCore({ source, output })));
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
