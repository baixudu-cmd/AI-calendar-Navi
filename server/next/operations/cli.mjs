// 运维CLI只由管理员显式调用，错误输出只含固定分类，不提供业务HTTP入口。
import { readPrivateJson, OperationError } from './contracts.mjs';
import { createBackup, verifyRecovery, resumeAfterBackup } from './recovery.mjs';
import { healthCheck } from './health.mjs';
import { notifyHealth,publishBackup,extendedCommand } from './extension-cli.mjs';

// 命令参数采用固定位置，避免把任意程序或SQL当作配置传入。
async function main(args) { const [command, ...values] = args; if (command === 'backup' && values.length === 1) {const plan=await readPrivateJson(values[0]);return publishBackup(plan,await createBackup(plan));} if (command === 'resume-after-backup' && values.length === 1) return resumeAfterBackup(await readPrivateJson(values[0])); if (command === 'health' && values.length === 1) {const plan=await readPrivateJson(values[0]);return notifyHealth(plan,await healthCheck(plan));} if (command === 'verify-recovery' && values.length === 3) return verifyRecovery({ archiveDirectory: values[0], targetDatabase: await readPrivateJson(values[1]), restoreDirectory: values[2] }); const extended=await extendedCommand(command,values);if(extended!==undefined)return extended;throw new OperationError('INVALID_OPERATIONS_COMMAND'); }
// 普通停止信号等待当前备份恢复服务后再退出，不能在停止存储后直接结束进程。
let interrupted = false; const stop = () => { interrupted = true; }; process.on('SIGTERM', stop); process.on('SIGINT', stop);
try { const result = await main(process.argv.slice(2)); console.log(JSON.stringify(result)); if (interrupted || result.failed || result.status === 'unknown') process.exitCode = 1; }
catch (error) { console.log(JSON.stringify({ status: 'failed', passed: 0, failed: 1, code: error instanceof OperationError ? error.code : 'OPERATIONS_FAILED' })); process.exitCode = 1; }
finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
