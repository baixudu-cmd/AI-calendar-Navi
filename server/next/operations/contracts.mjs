// 宿主运维配置只接受显式资源，不允许业务请求选择命令或恢复生产目录。
import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';

export class OperationError extends Error {
  // 运维错误只公开分类，不携带命令输出、文件正文或凭据。
  constructor(code) { super(code); this.name = 'OperationError'; this.code = code; }
}
// 接口采用闭合字段，拼错的配置不能静默生效。
export function fields(value, allowed) { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new OperationError('INVALID_OPERATIONS_CONFIG'); }
// 明确目录不能含控制字符、父目录简写或根目录。
export function absolute(value) { if (typeof value !== 'string' || !path.isAbsolute(value) || value === '/' || value !== path.normalize(value) || /[\x00-\x1f\x7f]/.test(value)) throw new OperationError('INVALID_OPERATIONS_PATH'); return value; }
// 私有配置以UTF-8读取，拒绝符号链接、宽权限和过大正文。
export async function readPrivateJson(filename) { absolute(filename); const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW); try { const info = await handle.stat(); if (!info.isFile() || info.mode & 0o077 || info.size > 131072) throw new OperationError('PRIVATE_CONFIG_INVALID'); return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile())); } catch (error) { if (error instanceof OperationError) throw error; throw new OperationError('PRIVATE_CONFIG_UNAVAILABLE'); } finally { await handle.close(); } }
// 命令只接受当前Navi独立服务，不能停止任意系统单元。
export function serviceName(value) { if (typeof value !== 'string' || !/^navi-[a-z0-9-]{1,100}(?:\.service)?$/.test(value)) throw new OperationError('INVALID_OPERATIONS_SERVICE'); return value.replace(/\.service$/, ''); }
// 可选微信通道只接受已确认的固定网关，统一顺序供备份、恢复记录与健康检查使用。
export function plannedServices(plan) {
  const { services } = plan;
  fields(services, ['api', 'workers', 'calendar', 'transport']);
  if (services.transport !== undefined && services.transport !== 'openclaw-gateway') throw new OperationError('INVALID_OPERATIONS_TRANSPORT');
  if (!Array.isArray(services.workers) || services.workers.length > 10) throw new OperationError('INVALID_OPERATIONS_SERVICE');
  const combined = Array.isArray(plan.runtimeFiles) && plan.runtimeFiles.length === 1 &&
    plan.runtimeFiles[0]?.role === 'combined' && serviceName(plan.runtimeFiles[0].service) === serviceName(services.api);
  if (Boolean(services.workers.length) === combined) throw new OperationError('INVALID_OPERATIONS_SERVICE');
  const names = [...(services.transport ? [services.transport] : []), ...[services.api, ...services.workers, services.calendar].map(serviceName)];
  if (new Set(names).size !== names.length) throw new OperationError('INVALID_OPERATIONS_SERVICE');
  return names;
}
// 备份数据库端口必须由实际容器映射再次确认，密码不会用于拼接命令。
export async function databaseConfig(reference) { fields(reference, ['configFile', 'container']); absolute(reference.configFile); if (!/^navi-[a-z0-9-]{1,100}$/.test(reference.container || '')) throw new OperationError('INVALID_DATABASE_CONTAINER'); const value = await readPrivateJson(reference.configFile); fields(value, ['host', 'port', 'user', 'database', 'password', 'ssl', 'max']); if (value.host !== '127.0.0.1' || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535 || !['user', 'database', 'password'].every(key => typeof value[key] === 'string' && value[key] && value[key].length < 2048 && !/[\x00\r\n]/.test(value[key]))) throw new OperationError('INVALID_DATABASE_CONFIG'); return value; }
// 停止范围必须明确覆盖接收、工作者和独立存储，不能留半套服务继续写入。
export function validatePlan(value) {
  fields(value, ['version', 'backupDirectory', 'database', 'services', 'secretsDirectory', 'calendarDirectory', 'privateFiles', 'publicFiles', 'certificateFile', 'diskDirectory', 'heartbeatFiles', 'runtimeFiles', 'alerts', 'offsite']);
  if (value.version !== 1) throw new OperationError('INVALID_OPERATIONS_CONFIG');
  for (const key of ['backupDirectory', 'secretsDirectory', 'calendarDirectory', 'certificateFile', 'diskDirectory']) absolute(value[key]);
  const services = plannedServices(value);
  for (const key of ['privateFiles', 'publicFiles']) { if (!Array.isArray(value[key]) || value[key].length > 50 || key === 'privateFiles' && !value[key].length) throw new OperationError('INVALID_OPERATIONS_CONFIG'); value[key].forEach(absolute); }
  if (!Array.isArray(value.heartbeatFiles) || value.heartbeatFiles.length > 10) throw new OperationError('INVALID_OPERATIONS_CONFIG');
  for (const entry of value.heartbeatFiles) { fields(entry, ['role', 'service', 'filename', 'maxAgeMs']); absolute(entry.filename); serviceName(entry.service); if (!services.includes(serviceName(entry.service)) || !['chat-worker', 'notification-worker', 'sync-worker'].includes(entry.role) || !Number.isSafeInteger(entry.maxAgeMs) || entry.maxAgeMs < 1000 || entry.maxAgeMs > 3600000) throw new OperationError('INVALID_OPERATIONS_CONFIG'); }
  if (!Array.isArray(value.runtimeFiles) || !value.runtimeFiles.length || value.runtimeFiles.length > 10) throw new OperationError('INVALID_OPERATIONS_CONFIG');
  const workerRoles = ['chat-worker', 'notification-worker', 'sync-worker'];
  const combined = value.services.workers.length === 0;
  const runtimeRoles = combined ? ['combined'] : ['api', ...workerRoles];
  for (const entry of value.runtimeFiles) {
    fields(entry, ['role', 'service', 'filename']); absolute(entry.filename);
    if (!services.includes(serviceName(entry.service)) || !runtimeRoles.includes(entry.role)) throw new OperationError('INVALID_OPERATIONS_CONFIG');
  }
  if (combined && (value.heartbeatFiles.length !== workerRoles.length || !workerRoles.every(role =>
    value.heartbeatFiles.some(entry => entry.role === role && serviceName(entry.service) === serviceName(value.services.api))))) {
    throw new OperationError('INVALID_OPERATIONS_CONFIG');
  }
  for (const source of [value.secretsDirectory, value.calendarDirectory, ...value.privateFiles, ...value.publicFiles]) if (source === value.backupDirectory || value.backupDirectory.startsWith(source + '/') || source.startsWith(value.backupDirectory + '/')) throw new OperationError('OVERLAPPING_BACKUP_PATHS');
  fields(value.database, ['configFile', 'container']); absolute(value.database.configFile);if(value.alerts!==undefined)alertsConfig(value.alerts);if(value.offsite!==undefined){offsiteConfig(value.offsite);if(value.offsite.sourceBackupDirectory&&value.offsite.sourceBackupDirectory!==value.backupDirectory)throw new OperationError('OFFSITE_SOURCE_DIRECTORY_MISMATCH');} return structuredClone(value);
}

// 告警配置只绑定独立管理员出站箱。
export function alertsConfig(value){fields(value,['directory','receiverFile','retryMs','maxQueued']);absolute(value.directory);if(value.receiverFile!==undefined)absolute(value.receiverFile);if(value.retryMs!==undefined&&(!Number.isSafeInteger(value.retryMs)||value.retryMs<1000||value.retryMs>86400000)||value.maxQueued!==undefined&&(!Number.isSafeInteger(value.maxQueued)||value.maxQueued<2||value.maxQueued>10000))throw new OperationError('INVALID_ALERT_CONFIG');return {...value,retryMs:value.retryMs??60000,maxQueued:value.maxQueued??1000};}

// 异地配置只保存目的地与外部恢复公钥引用。
export function offsiteConfig(value){fields(value,['directory','endpointFile','publicKeyFile','retentionDays','maxArchiveBytes','sourceBackupDirectory']);absolute(value.directory);for(const name of ['endpointFile','publicKeyFile','sourceBackupDirectory'])if(value[name]!==undefined)absolute(value[name]);if(value.retentionDays!==undefined&&(!Number.isSafeInteger(value.retentionDays)||value.retentionDays<1||value.retentionDays>3650)||value.maxArchiveBytes!==undefined&&(!Number.isSafeInteger(value.maxArchiveBytes)||value.maxArchiveBytes<1||value.maxArchiveBytes>2**32-33554432))throw new OperationError('INVALID_OFFSITE_CONFIG');if(value.sourceBackupDirectory&&(value.directory===value.sourceBackupDirectory||value.directory.startsWith(value.sourceBackupDirectory+'/')||value.sourceBackupDirectory.startsWith(value.directory+'/')))throw new OperationError('OVERLAPPING_BACKUP_PATHS');return {...value,retentionDays:value.retentionDays??30,maxArchiveBytes:value.maxArchiveBytes??2**32-33554432};}
