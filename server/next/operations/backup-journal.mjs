// 停止服务前持久记录原状态与停止意图；宿主崩溃后只能按当次记录恢复原来运行的服务。
import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { OperationError, readPrivateJson, plannedServices } from './contracts.mjs';
import { privateDirectory } from './files.mjs';
import { checked } from './system.mjs';

const ACTIVE = '.active-backup';
// Linux进程启动标识与主机bootID共同防止PID复用，无法确认时禁止外部接管。
export async function processIdentity(processId = process.pid) {
  if (!Number.isSafeInteger(processId) || processId < 1) throw new OperationError('BACKUP_OWNER_IDENTITY_INVALID');
  let bootId;try{bootId=(await fs.readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();}catch{throw new OperationError('BACKUP_OWNER_IDENTITY_UNAVAILABLE');}
  try { const stat = await fs.readFile('/proc/' + processId + '/stat', 'utf8'), values = stat.slice(stat.lastIndexOf(')') + 2).split(' '), startId = values[19]; if (!/^[a-f0-9-]{36}$/.test(bootId) || !/^\d+$/.test(startId)) throw new OperationError('BACKUP_OWNER_IDENTITY_INVALID'); return { processId, bootId, startId }; }
  catch (error) { if (error.code === 'ENOENT' && process.platform === 'linux') return null; if (error instanceof OperationError) throw error; throw new OperationError('BACKUP_OWNER_IDENTITY_UNAVAILABLE'); }
}
// 内核文件锁覆盖备份与恢复，父进程死亡时不会留下需要猜测期限的活锁。
export async function withHostLock(directory, callback) {
  const filename = path.join(directory, '.operations.lock'), handle = await fs.open(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600); try { const stat = await handle.stat(); if (!stat.isFile() || stat.mode & 0o077) throw new OperationError('BACKUP_LOCK_UNAVAILABLE'); } finally { await handle.close(); }
  const child = spawn('flock', ['-n', filename, process.execPath, fileURLToPath(new URL('./lock-holder.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {}); const ended = new Promise(resolve => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => { let buffer = ''; const timer = setTimeout(() => reject(new OperationError('BACKUP_LOCK_UNAVAILABLE')), 5000); child.once('error', () => { clearTimeout(timer); reject(new OperationError('BACKUP_LOCK_UNAVAILABLE')); }); child.once('close', code => { clearTimeout(timer); reject(new OperationError(code === 1 ? 'BACKUP_ALREADY_RUNNING' : 'BACKUP_LOCK_UNAVAILABLE')); }); child.stdout.on('data', value => { buffer += value; if (buffer === 'LOCKED\n') { clearTimeout(timer); resolve(); } else if (buffer.length > 128) { clearTimeout(timer); reject(new OperationError('BACKUP_LOCK_UNAVAILABLE')); } }); });
    return await callback();
  } finally { child.stdin.end(); await ended; }
}
// 文件与父目录同时fsync，崩溃后只会读到提交前或提交后的完整状态。
export async function writeDurableJournal(filename, value) {
  const temporary = filename + '.' + randomUUID() + '.tmp'; let file;
  try { file = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); await file.writeFile(JSON.stringify(value), 'utf8'); await file.sync(); await file.close(); file = undefined; await fs.rename(temporary, filename); const directory = await fs.open(path.dirname(filename), constants.O_RDONLY); try { await directory.sync(); } finally { await directory.close(); } }
  catch { throw new OperationError('BACKUP_JOURNAL_WRITE_FAILED'); }
  finally { await file?.close(); }
}
// 服务计划摘要只包含名称和次序，不保存数据库或账户凭据。
function servicePlan(plan) { return plannedServices(plan); }
// 原计划改变后拒绝凭旧记录启服务，管理员必须先核对原配置。
function fingerprint(plan) { return createHash('sha256').update(JSON.stringify(servicePlan(plan))).digest('hex'); }
// 身份比较要求PID、启动标识与bootID全部一致。
function sameOwner(left, right) { return Boolean(right && left.processId === right.processId && left.bootId === right.bootId && left.startId === right.startId); }
// 记录缺字段或范围超出原计划时不尝试启动任何服务。
function validateRecord(plan, value) { if (value?.version !== 1 || !/^[a-f0-9-]{36}$/.test(value.generation || '') || value.planFingerprint !== fingerprint(plan) || !value.owner || !Number.isSafeInteger(value.owner.processId) || !value.owner.bootId || !value.owner.startId || !['claimed', 'stopping', 'restoring', 'restored'].includes(value.phase) || !Array.isArray(value.originalActive) || !Array.isArray(value.stopIntent) || !Array.isArray(value.resumed) || value.originalActive.some(name => !servicePlan(plan).includes(name)) || value.stopIntent.some(name => !value.originalActive.includes(name)) || value.resumed.some(name => !value.stopIntent.includes(name)) || [value.originalActive, value.stopIntent, value.resumed].some(list => new Set(list).size !== list.length)) throw new OperationError('BACKUP_JOURNAL_INVALID'); return value; }
// 正常完成和外部恢复都以原记录为审计，不删除持久锁记录。
async function archive(plan, record) { const source = path.join(plan.backupDirectory, ACTIVE), destination = path.join(plan.backupDirectory, '.backup-audit-' + record.generation + '.json'); try { try{await fs.link(source, destination);}catch(error){if(error.code!=='EEXIST')throw error;const prior=validateRecord(plan,await readPrivateJson(destination));if(prior.generation!==record.generation||prior.phase!=='restored'||prior.stopIntent.some(service=>!prior.resumed.includes(service)))throw new OperationError('BACKUP_JOURNAL_ARCHIVE_FAILED');} await fs.unlink(source); const directory = await fs.open(plan.backupDirectory, constants.O_RDONLY); try { await directory.sync(); } finally { await directory.close(); } } catch { throw new OperationError('BACKUP_JOURNAL_ARCHIVE_FAILED'); } }

// 调用方已经持有内核锁，持久记录始终先于第一条停止命令。
export async function newBackupJournal(plan, { identityFor = processIdentity, write = writeDurableJournal, now = Date.now } = {}) {
  const filename = path.join(plan.backupDirectory, ACTIVE); try { await fs.lstat(filename); throw new OperationError('BACKUP_RECOVERY_REQUIRED'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const owner = await identityFor(process.pid); if (!owner) throw new OperationError('BACKUP_OWNER_IDENTITY_UNAVAILABLE');
  let value = { version: 1, generation: randomUUID(), owner, planFingerprint: fingerprint(plan), createdAt: now(), phase: 'claimed', originalActive: [], stopIntent: [], resumed: [] }; await write(filename, value);
  // 只有原进程和当前代际可以继续写停止或恢复事实。
  async function commit(next) { const actual = validateRecord(plan, await readPrivateJson(filename)); if (actual.generation !== value.generation || !sameOwner(value.owner, await identityFor(process.pid))) throw new OperationError('BACKUP_JOURNAL_FENCE_LOST'); await write(filename, next); value = next; }
  return {
    begin: async (active,backupId) => commit({ ...value, originalActive: active, ...(backupId?{backupId}:{}) }),
    prepareStop: async service => { if (!value.originalActive.includes(service) || value.stopIntent.includes(service)) throw new OperationError('BACKUP_JOURNAL_INVALID'); await commit({ ...value, phase: 'stopping', stopIntent: [...value.stopIntent, service] }); },
    resumed: async service => { if (!value.stopIntent.includes(service)) throw new OperationError('BACKUP_JOURNAL_INVALID'); await commit({ ...value, phase: 'restoring', resumed: [...new Set([...value.resumed, service])] }); },
    finish: async () => { if (value.stopIntent.some(service => !value.resumed.includes(service))) throw new OperationError('SERVICE_RESTART_FAILED'); await commit({ ...value, phase: 'restored', restoredAt: now() }); },
    archive: async () => { if (value.phase !== 'restored') return; await archive(plan, value); },
  };
}

// 备份进程已经退出后，ExecStopPost才能恢复其持久停止意图；并发恢复仍共用内核锁。
export async function resumeBackupJournal(plan, { run, identityFor = processIdentity, write = writeDurableJournal, lock = withHostLock, now = Date.now } = {}) {
  await privateDirectory(plan.backupDirectory, { create: true });
  // 进程被强停后，内核锁子进程需要处理EOF；只在原拥有者已死时短暂等待释放。
  const recover = async () => {
    const filename = path.join(plan.backupDirectory, ACTIVE); let value; try { value = validateRecord(plan, await readPrivateJson(filename)); } catch (error) { if (error.code === 'ENOENT') return { status: 'complete', passed: 1, failed: 0, resumed: 0 }; throw error; }
    if (sameOwner(value.owner, await identityFor(value.owner.processId))) throw new OperationError('BACKUP_OWNER_STILL_RUNNING');
    if (value.recoverer && sameOwner(value.recoverer, await identityFor(value.recoverer.processId))) throw new OperationError('BACKUP_RECOVERY_ALREADY_RUNNING');
    const recoverer = await identityFor(process.pid); if (!recoverer) throw new OperationError('BACKUP_OWNER_IDENTITY_UNAVAILABLE');
    value = { ...value, phase: value.phase === 'restored' ? 'restored' : 'restoring', recoverer, recoveryStartedAt: now() }; await write(filename, value);
    let failures = 0, resumed = 0;
    for (const service of [...value.stopIntent].reverse()) {
      if (value.resumed.includes(service)) continue;
      try { const current = await run('systemctl', ['is-active', service]); if (!(current.code === 0 && current.stdout.trim() === 'active')) { await checked(run, 'systemctl', ['start', service]); if ((await checked(run, 'systemctl', ['is-active', service])).trim() !== 'active') throw new OperationError('SERVICE_RESTART_FAILED'); } value = { ...value, resumed: [...value.resumed, service] }; await write(filename, value); resumed++; } catch { failures++; }
    }
    if (failures) throw new OperationError('SERVICE_RESTART_FAILED');
    value = { ...value, phase: 'restored', restoredAt: now(), recoveredAfterCrash: true }; await write(filename, value); await archive(plan, value);
    return { status: 'complete', passed: 1, failed: 0, resumed };
  };
  for(let attempt=0;attempt<250;attempt++)try{return await lock(plan.backupDirectory,recover);}catch(error){
    if(error.code!=='BACKUP_ALREADY_RUNNING')throw error;
    let record;try{record=validateRecord(plan,await readPrivateJson(path.join(plan.backupDirectory,ACTIVE)));}catch(readError){if(readError.code!=='ENOENT')throw readError;}
    if(record&&sameOwner(record.owner,await identityFor(record.owner.processId)))throw new OperationError('BACKUP_OWNER_STILL_RUNNING');
    if(record?.recoverer&&sameOwner(record.recoverer,await identityFor(record.recoverer.processId)))throw new OperationError('BACKUP_RECOVERY_ALREADY_RUNNING');
    if(attempt===249)throw error;await new Promise(resolve=>setTimeout(resolve,20));
  }
}
