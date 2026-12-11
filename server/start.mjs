// 启动公开服务端。带配置时使用管理员指定的私有目录，本机演示单独使用临时目录。
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntime } from './next/runtime/index.mjs';
import { loadConfig } from './next/runtime/config.mjs';

// 演示模式只启动实际 HTTP/队列入口，不创建账号或调用模型。
async function demoConfig() {
    // macOS 的系统临时目录可能经过符号链接。只在演示模式下先解析其真实路径。
    const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'navi-demo-'));
    return {
        version: 1, http: { host: '127.0.0.1', port: Number(process.env.NAVI_PORT ?? 3000) },
        repository: { type: 'file', directory: path.join(directory, 'records') },
        secretsDirectory: path.join(directory, 'secrets'),
        legacyDirectory: fileURLToPath(new URL('./next/legacy', import.meta.url)),
        model: { envFile: path.join(directory, 'unused-model.env') },
        queue: { intervalMs: 1000 }, role: 'combined',
    };
}
// SIGTERM/SIGINT 会让服务等待已接收请求完成再退出。
async function main() {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--config')) throw Error('使用 npm start 或 npm start -- --config /绝对路径/config.json');
    const config = args.length ? await loadConfig(path.resolve(args[1])) : await demoConfig();
    const runtime = await createRuntime(config, { onError: e => console.error(e.code) });
    const address = await runtime.start();
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => runtime.close().catch(() => { process.exitCode = 1; }));
    if (address?.port) console.log('Navi http://127.0.0.1:' + address.port + '/health');
    else console.log('Navi ' + config.role);
}
main().catch(error => { console.error(error.code || error.message); process.exitCode = 1; });
