// 宿主备份先暂停已运行写入者，再保存数据库、密文、日历与配置；恢复验证只创建隔离副本。
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { OperationError, validatePlan, databaseConfig, absolute, plannedServices } from './contracts.mjs';
import { privateDirectory, copyPrivate, inventory, verifyArchive, archivePath } from './files.mjs';
import { runCommand, checked, mappedDatabase, pgArguments } from './system.mjs';
import { verifyRadicaleCopy } from './radicale.mjs';
import { withHostLock, newBackupJournal, resumeBackupJournal } from './backup-journal.mjs';

const COUNTS = "SELECT json_build_object('scopes',(SELECT count(*) FROM navi_next_scopes),'records',(SELECT count(*) FROM navi_next_records));";
// 数据量核对只返回计数，不把任何个人业务字段写到运维摘要。
async function tableCounts(run, reference, db) { const result = await checked(run, 'podman', pgArguments(reference, db, 'psql', ['-X', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', COUNTS]), { env: { PGPASSWORD: db.password } }); let value; try { value = JSON.parse(result.trim()); } catch { throw new OperationError('DATABASE_COUNTS_INVALID'); } if (!['scopes', 'records'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) || Object.keys(value).length !== 2) throw new OperationError('DATABASE_COUNTS_INVALID'); return value; }
// 运维报告也要私有，失败不会将上游命令输出拼进记录。
async function reportFile(directory, value) { await fs.writeFile(path.join(directory, 'result.json'), JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); }
// 系统服务只保留操作前的活跃状态，失败后不会误启动原来停用的工作者。
async function activeServices(run, services) { const result = []; for (const service of services) { const state = await run('systemctl', ['is-active', service]); if (state.code === 0 && state.stdout.trim() === 'active') result.push(service); else if (!['inactive', 'failed'].includes(state.stdout.trim())) throw new OperationError('SERVICE_STATE_UNKNOWN'); } return result; }

// 返回值只包含备份编号和结果，凭据及配置仍留在私有归档。
async function runBackup(rawPlan, { run = runCommand, now = Date.now, id = randomUUID, journal } = {}) {
  const plan = validatePlan(rawPlan), db = await databaseConfig(plan.database); await privateDirectory(plan.backupDirectory, { create: true }); await mappedDatabase(run, plan.database, db);
  const stamp = now(); if (!Number.isSafeInteger(stamp) || stamp < 0) throw new OperationError('INVALID_OPERATIONS_CLOCK'); const backupId = 'navi-backup-' + stamp + '-' + id(); if (!/^navi-backup-\d+-[a-f0-9-]{36}$/.test(backupId)) throw new OperationError('INVALID_BACKUP_ID');
  const directory = path.join(plan.backupDirectory, backupId); await fs.mkdir(directory, { mode: 0o700 });
  const order = plannedServices(plan), stopped = [], result = { version: 1, backupId, status: 'failed', failed: 0, passed: 0 };
  let active = [], primary, restoration;
  try {
    active = await activeServices(run, order);
    await journal.begin(active,backupId);
    // 先停接收，再等待工作者退出，最后停日历存储，保证快照跨组件一致。
    for (const service of active) { await journal.prepareStop(service); stopped.push(service); await checked(run, 'systemctl', ['stop', service]); }
    for (const service of active) { const state = await run('systemctl', ['is-active', service]); if (!['inactive', 'failed'].includes(state.stdout.trim())) throw new OperationError('SERVICE_NOT_QUIESCENT'); }
    await fs.mkdir(path.join(directory, 'payload'), { mode: 0o700 });
    const dump = path.join(directory, 'payload', 'database.dump');
    await checked(run, 'podman', pgArguments(plan.database, db, 'pg_dump', ['--format=custom', '--no-owner', '--no-privileges']), { env: { PGPASSWORD: db.password }, outputFile: dump });
    const counts = await tableCounts(run, plan.database, db);
    await copyPrivate(plan.secretsDirectory, path.join(directory, 'payload', 'secrets'), { requirePrivate: true });
    await copyPrivate(plan.calendarDirectory, path.join(directory, 'payload', 'calendar'));
    await fs.mkdir(path.join(directory, 'payload', 'configuration'), { mode: 0o700 });
    const files = [...new Set([plan.database.configFile, ...plan.privateFiles, ...plan.runtimeFiles.map(entry => entry.filename)])], entries = [];
    for (const [index, source] of files.entries()) { const relative = 'payload/configuration/private-' + index; await copyPrivate(source, archivePath(directory, relative), { requirePrivate: true }); entries.push({ kind: 'private', index, source, path: relative }); }
    for (const [index, source] of plan.publicFiles.entries()) { const relative = 'payload/configuration/public-' + index; await copyPrivate(source, archivePath(directory, relative)); entries.push({ kind: 'public', index, source, path: relative }); }
    await fs.writeFile(path.join(directory, 'payload', 'configuration', 'resources.json'), JSON.stringify({ version: 1, entries, databaseCounts: counts }, null, 2), { encoding: 'utf8', mode: 0o600 });
    // 恢复结果属于归档清单的一部分，因此只在所有原服务恢复后才写入完成清单。
    result.passed = 1; result.databaseCounts = counts;
  } catch (error) { primary = error instanceof OperationError ? error : new OperationError('BACKUP_FAILED'); }
  finally {
    // 反向恢复先启存储，再启工作者和接收；任一失败仍继续恢复其余原服务。
    for (const service of [...stopped].reverse()) try { await checked(run, 'systemctl', ['start', service]); const current = await checked(run, 'systemctl', ['is-active', service]); if (current.trim() !== 'active') throw new OperationError('SERVICE_RESTART_FAILED'); await journal.resumed(service); } catch { restoration = new OperationError('SERVICE_RESTART_FAILED'); }
    if(!restoration)try{await journal.finish();}catch{restoration=new OperationError('BACKUP_JOURNAL_WRITE_FAILED');}
    if (!primary && !restoration) result.status = 'complete'; else { result.failed = 1; result.code = restoration?.code || primary.code; }
    await reportFile(directory, result);
  }
  if (result.status === 'complete') { const files = await inventory(directory); await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ version: 1, status: 'complete', createdAt: stamp, databaseCounts: result.databaseCounts, files }, null, 2), { encoding: 'utf8', mode: 0o600 }); await verifyArchive(directory); return { backupId, status: 'complete', passed: 1, failed: 0 }; }
  throw Object.assign(new OperationError(result.code), { backupId });
}

// 独占目录覆盖停止到恢复的整段流程，第二个进程不能在半次快照中重启服务。
export async function createBackup(rawPlan, options = {}) {
  const plan = validatePlan(rawPlan); await privateDirectory(plan.backupDirectory, { create: true });
  return (options.lock || withHostLock)(plan.backupDirectory,async()=>{const journal=await newBackupJournal(plan,options);try{return await runBackup(plan,{...options,journal});}finally{await journal.archive();}});
}

// systemd停止后只恢复已退出备份的持久意图，不创建新备份或操作原来停用的服务。
export async function resumeAfterBackup(rawPlan, options = {}) { const plan = validatePlan(rawPlan); return resumeBackupJournal(plan, { run: runCommand, ...options }); }

// 恢复只接受专用测试库入口，并在其中新建随机数据库；绝不清空既有测试库或正式库。
export async function verifyRecovery({ archiveDirectory, targetDatabase, restoreDirectory }, { run = runCommand, id = randomUUID } = {}) {
  absolute(archiveDirectory); absolute(restoreDirectory); const manifest = await verifyArchive(archiveDirectory), db = await databaseConfig(targetDatabase);
  if (db.port !== 55436 || db.database !== 'navi_next_test' || targetDatabase.container !== 'navi-next-pg-test-20261104') throw new OperationError('PRODUCTION_RESTORE_FORBIDDEN');
  await mappedDatabase(run, targetDatabase, db); await privateDirectory(restoreDirectory, { create: true });
  if (restoreDirectory === archiveDirectory || restoreDirectory.startsWith(archiveDirectory + '/') || archiveDirectory.startsWith(restoreDirectory + '/') || /^\/(?:etc|opt)(?:\/|$)/.test(restoreDirectory) || /\/navi-calendar-store(?:\/|$)/.test(restoreDirectory)) throw new OperationError('PRODUCTION_RESTORE_FORBIDDEN');
  const suffix = id().replaceAll('-', ''); if (!/^[a-f0-9]{32}$/.test(suffix)) throw new OperationError('INVALID_RECOVERY_ID'); const database = 'navi_restore_' + suffix, directory = await fs.mkdtemp(path.join(restoreDirectory, 'navi-recovery-'));
  await fs.chmod(directory, 0o700);
  const query = 'CREATE DATABASE ' + database + ';';
  await checked(run, 'podman', pgArguments(targetDatabase, db, 'psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-c', query]), { env: { PGPASSWORD: db.password } });
  const restoredDb = { ...db, database };
  await checked(run, 'podman', pgArguments(targetDatabase, restoredDb, 'pg_restore', ['--exit-on-error', '--no-owner', '--no-privileges']), { env: { PGPASSWORD: db.password }, inputFile: path.join(archiveDirectory, 'payload', 'database.dump') });
  const actual = await tableCounts(run, targetDatabase, restoredDb); if (JSON.stringify(actual) !== JSON.stringify(manifest.databaseCounts)) throw new OperationError('RECOVERY_COUNTS_MISMATCH');
  for (const name of ['secrets', 'calendar', 'configuration']) await copyPrivate(path.join(archiveDirectory, 'payload', name), path.join(directory, name), { requirePrivate: true });
  // 目录内容必须与归档完全一致，不能只以复制命令成功作为恢复证据。
  for (const name of ['secrets', 'calendar', 'configuration']) if (JSON.stringify(await inventory(path.join(directory, name))) !== JSON.stringify(await inventory(path.join(archiveDirectory, 'payload', name)))) throw new OperationError('RECOVERY_FILES_MISMATCH');
  const calendar = await verifyRadicaleCopy(directory, { run });
  const result = { status: 'complete', passed: 3, failed: 0, database, directory, databaseCounts: actual, calendar }; await reportFile(directory, result); return result;
}
