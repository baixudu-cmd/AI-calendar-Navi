// 外部命令只通过参数数组执行，凭据经临时子进程环境传入，不出现在命令行和报告中。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { OperationError } from './contracts.mjs';

// 标准输出可以直接写私有文件，错误始终转换为固定分类。
export async function runCommand(command, args, { env = {}, outputFile, inputFile, timeoutMs = 120000 } = {}) {
  let output, input;
  try {
    if (outputFile) output = await fs.open(outputFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    if (inputFile) input = await fs.open(inputFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    return await new Promise((resolve, reject) => {
      let timedOut = false, overflow = false, size = 0; const chunks = [];
      const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: [input?.fd ?? 'ignore', output?.fd ?? 'pipe', 'ignore'] });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }, timeoutMs);
      child.stdout?.on('data', chunk => { size += chunk.length; if (size > 1048576) { overflow = true; child.kill('SIGTERM'); } else chunks.push(chunk); });
      child.once('error', () => { clearTimeout(timer); reject(new OperationError('HOST_COMMAND_UNAVAILABLE')); });
      child.once('close', code => { clearTimeout(timer); if (timedOut || overflow) reject(new OperationError(timedOut ? 'HOST_COMMAND_TIMEOUT' : 'HOST_COMMAND_OUTPUT_LIMIT')); else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') }); });
    });
  } finally { await input?.close(); await output?.close(); }
}
// 操作命令必须成功，非零结果不携带供应商或系统正文。
export async function checked(run, command, args, options) { const value = await run(command, args, options); if (value?.code !== 0) throw new OperationError('HOST_COMMAND_FAILED'); return value.stdout || ''; }
// PostgreSQL客户端在明确容器内运行，容器映射必须与私有连接文件一致。
export async function mappedDatabase(run, reference, db) { const mapped = await checked(run, 'podman', ['port', reference.container, '5432/tcp']); if (mapped.trim() !== '127.0.0.1:' + db.port) throw new OperationError('DATABASE_MAPPING_MISMATCH'); }
// 容器复制环境变量时只传名称，原密码不进入argv。
export function pgArguments(reference, db, binary, args = []) { return ['exec', '-i', '--env', 'PGPASSWORD', reference.container, binary, '-h', '127.0.0.1', '-p', '5432', '-U', db.user, '-d', db.database, ...args]; }
