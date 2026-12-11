// 候选服务命令行只接受显式配置，进程输出不包含用户交代、令牌或底层异常正文。
import path from 'node:path';
import { loadConfig } from './runtime/config.mjs';
import { createRuntime } from './runtime/index.mjs';

// 命令行不推断配置文件位置，避免启动时误用原服务配置。
async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--config' || !path.isAbsolute(args[1])) throw Object.assign(Error('启动参数无效'), { code: 'CONFIG_ARGUMENT_REQUIRED' });
  const runtime = await createRuntime(await loadConfig(args[1]), { onError: value => console.error(JSON.stringify(value)) });
  const stop = () => { runtime.close().catch(error => { console.error(JSON.stringify({ code: /^[A-Z_0-9]{1,80}$/.test(error.code) ? error.code : 'RUNTIME_STOP_FAILED' })); process.exitCode = 1; }); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { await runtime.start(); console.log(JSON.stringify({ service: 'navi-next', status: 'listening' })); }
  catch (error) { await runtime.close(); throw error; }
}

await main().catch(error => { console.error(JSON.stringify({ code: /^[A-Z_0-9]{1,80}$/.test(error.code) ? error.code : 'RUNTIME_START_FAILED' })); process.exitCode = 1; });
