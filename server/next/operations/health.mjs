// 宿主健康检查只读取进程、证书、磁盘、数据库与扫描心跳，不接触聊天或日历正文。
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, X509Certificate } from 'node:crypto';
import { OperationError, validatePlan, databaseConfig, readPrivateJson, absolute, plannedServices } from './contracts.mjs';
import { privateDirectory } from './files.mjs';
import { runCommand, checked, mappedDatabase, pgArguments } from './system.mjs';

// 心跳只保存本进程代际、角色、完成时间及失败数，不能传入业务正文。
export function createHeartbeatWriter({ filename, role, clock = Date.now, processId = process.pid } = {}) {
  absolute(filename); if (!['chat-worker', 'notification-worker', 'sync-worker'].includes(role) || !Number.isSafeInteger(processId) || processId < 1) throw new OperationError('INVALID_HEARTBEAT_CONFIG');
  return async function pulse({ failed = 0 } = {}) { if (!Number.isSafeInteger(failed) || failed < 0) throw new OperationError('INVALID_HEARTBEAT_RESULT'); const at = clock(); if (!Number.isSafeInteger(at) || at < 0) throw new OperationError('INVALID_OPERATIONS_CLOCK'); await privateDirectory(path.dirname(filename), { create: true }); const temporary = filename + '.' + randomUUID() + '.tmp'; await fs.writeFile(temporary, JSON.stringify({ version: 1, role, processId, completedAt: at, failed }), { encoding: 'utf8', mode: 0o600, flag: 'wx' }); await fs.rename(temporary, filename); };
}
// systemctl输出只抽取固定字段，额外输出不进入报告。
function properties(value) { return Object.fromEntries(value.split('\n').filter(line => /^(?:ActiveState|SubState|MainPID|NRestarts)=/.test(line)).map(line => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)]; })); }

// 每个探针独立失败，数据库暂时离线不掩盖工作者心跳或证书结果。
export async function healthCheck(rawPlan, { run = runCommand, now = Date.now, disk = filename => fs.statfs(filename), certificate = filename => fs.readFile(filename, 'utf8'), minDiskBytes = 268435456, minDiskRatio = 0.05, minCertificateDays = 7 } = {}) {
  const plan = validatePlan(rawPlan), at = now(); if (!Number.isSafeInteger(at) || at < 0 || !Number.isFinite(minDiskRatio) || minDiskRatio < 0 || minDiskRatio > 1 || !Number.isSafeInteger(minDiskBytes) || minDiskBytes < 0 || !Number.isFinite(minCertificateDays) || minCertificateDays < 0) throw new OperationError('INVALID_HEALTH_CONFIG');
  const checks = [], processes = new Map();
  // 探针错误只使用固定分类，绝不引用异常message。
  async function check(kind, name, fn) { try { const detail = await fn(); checks.push({ kind, ...(name ? { name } : {}), status: 'passed', ...detail }); } catch (error) { checks.push({ kind, ...(name ? { name } : {}), status: error.code === 'HEARTBEAT_UNAVAILABLE' ? 'unknown' : 'failed', code: error instanceof OperationError ? error.code : 'HEALTH_PROBE_FAILED' }); } }
  const services = plannedServices(plan);
  await Promise.all(services.map(service => check('service', service, async () => { const result = properties(await checked(run, 'systemctl', ['show', service, '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'NRestarts'])); if (result.ActiveState !== 'active' || !/^[1-9]\d*$/.test(result.MainPID || '') || !/^\d+$/.test(result.NRestarts || '')) throw new OperationError('SERVICE_NOT_RUNNING'); processes.set(service, Number(result.MainPID)); return { restarts: Number(result.NRestarts) }; })));
  await Promise.all(plan.runtimeFiles.map(entry => check('role', entry.role, async () => { const value = await readPrivateJson(entry.filename); if (value.role !== entry.role) throw new OperationError('RUNTIME_ROLE_MISMATCH'); return {}; })));
  await Promise.all([
    check('certificate', undefined, async () => { const text = await certificate(plan.certificateFile); if (Buffer.byteLength(text) > 131072) throw new OperationError('CERTIFICATE_UNAVAILABLE'); const parsed = new X509Certificate(text), validFrom = Date.parse(parsed.validFrom), validTo = Date.parse(parsed.validTo); if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || at < validFrom) throw new OperationError('CERTIFICATE_INVALID'); const daysRemaining = Math.floor((validTo - at) / 86400000); if (daysRemaining < minCertificateDays) throw new OperationError('CERTIFICATE_EXPIRING'); return { daysRemaining }; }),
    check('disk', undefined, async () => { const stat = await disk(plan.diskDirectory), total = Number(stat.blocks) * Number(stat.bsize), free = Number(stat.bavail) * Number(stat.bsize); if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < minDiskBytes || free / total < minDiskRatio) throw new OperationError('DISK_SPACE_LOW'); return { freeBytes: free }; }),
    check('database', undefined, async () => { const db = await databaseConfig(plan.database); await mappedDatabase(run, plan.database, db); const value = await checked(run, 'podman', pgArguments(plan.database, db, 'psql', ['-X', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT 1;']), { env: { PGPASSWORD: db.password }, timeoutMs: 10000 }); if (value.trim() !== '1') throw new OperationError('DATABASE_UNAVAILABLE'); return {}; }),
    ...plan.heartbeatFiles.map(entry => check('heartbeat', entry.role, async () => { let value; try { value = await readPrivateJson(entry.filename); } catch { throw new OperationError('HEARTBEAT_UNAVAILABLE'); } if (value.version !== 1 || value.role !== entry.role || !Number.isSafeInteger(value.completedAt) || !Number.isSafeInteger(value.failed) || value.failed < 0) throw new OperationError('HEARTBEAT_INVALID'); if (!processes.has(entry.service) || processes.get(entry.service) !== value.processId) throw new OperationError('HEARTBEAT_PROCESS_MISMATCH'); if (value.completedAt > at + 1000 || at - value.completedAt > entry.maxAgeMs) throw new OperationError('HEARTBEAT_STALE'); if (value.failed) throw new OperationError('WORKER_SCAN_FAILED'); return { ageMs: Math.max(0, at - value.completedAt) }; })),
  ]);
  checks.sort((a, b) => (a.kind + (a.name || '')).localeCompare(b.kind + (b.name || '')));
  const passed = checks.filter(row => row.status === 'passed').length, failed = checks.filter(row => row.status === 'failed').length, unknown = checks.filter(row => row.status === 'unknown').length;
  return { status: failed ? 'failed' : unknown ? 'unknown' : 'healthy', passed, failed, unknown, checkedAt: at, checks };
}
