// 宿主只读取显式配置文件；模型与数据库凭据不会进入业务请求或错误输出。
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { runtimeRoles } from './roles.mjs';
import { portalAddress } from '../portal/contracts.mjs';
import { MAX_WECHAT_DEBOUNCE_MS } from '../core/wechat-burst.mjs';
import { parse } from 'dotenv';
import { validModelRequestOptions } from '../../model-request-options.mjs';

// 配置错误只公开字段名称，不能携带字段值或文件正文。
function invalid(field) { throw Object.assign(Error('服务配置无效：' + field), { code: 'INVALID_RUNTIME_CONFIG' }); }

// 配置采用闭合字段，防止拼错字段后悄悄使用默认值。
function fields(value, allowed, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) invalid(field);
}

// 所有运行目录和凭据位置都需要宿主明确填写绝对路径。
function absolute(value, field) { if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)) invalid(field); return value; }

// 来源编号仅用于宿主路由，不接受路径、原型键或自由文本。
export function validModelSourceId(value) { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value); }

// 默认与可选来源采用同一凭据合同，可选来源不能夹带授权表或嵌套来源。
function modelSource(value, field, extra = []) {
  fields(value, ['url', 'tokenFile', 'envFile', 'urlEnv', 'tokenEnv', 'timeoutMs', 'requestOptions', ...extra], field);
  if ((value.tokenFile !== undefined) === (value.envFile !== undefined)) invalid(field + '.credentials');
  if (value.tokenFile) { absolute(value.tokenFile, field + '.tokenFile'); if (typeof value.url !== 'string' || value.urlEnv !== undefined || value.tokenEnv !== undefined) invalid(field + '.url'); }
  else { absolute(value.envFile, field + '.envFile'); for (const name of ['urlEnv', 'tokenEnv']) if (value[name] !== undefined && (typeof value[name] !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(value[name]))) invalid(field + '.' + name); }
  if (value.url !== undefined) modelAddress(value.url, field + '.url');
  if (value.timeoutMs !== undefined && (!Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 1000 || value.timeoutMs > 120000)) invalid(field + '.timeoutMs');
  if (value.requestOptions !== undefined && !validModelRequestOptions(value.requestOptions)) invalid(field + '.requestOptions');
}

// 来源只连HTTPS或明确的本机网关；错误不含地址及其中的凭据。
function modelAddress(value, field) {
  let target; try { if (typeof value !== 'string') invalid(field); target = new URL(value); } catch { invalid(field); }
  if (target.username || target.password || target.search || target.hash || target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(target.hostname))) invalid(field);
}

// 读取大小受限的UTF-8普通文件；秘密文件不能开放给组或其他用户。
export async function readHostFile(filename, { privateFile = false, maxBytes = 1024 * 1024 } = {}) {
  absolute(filename, 'file');
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes || privateFile && (info.mode & 0o077)) invalid('privateFile');
    const chunks = []; let size = 0;
    for (;;) {
      const buffer = Buffer.alloc(Math.min(65536, maxBytes + 1 - size));
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      size += bytesRead; if (size > maxBytes) invalid('fileSize');
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally { await handle.close(); }
}

// 配置不包含直接令牌或密码；测试可在装配时注入已构建的外部端口。
export function validateConfig(config) {
  fields(config, ['version', 'http', 'repository', 'secretsDirectory', 'legacyDirectory', 'model', 'wechat', 'credentialDelivery', 'queue', 'reminders', 'briefings', 'memoryDream', 'role', 'sync', 'product', 'portal', 'hostedCalendar', 'operations'], 'root');
  if (config.version !== 1) invalid('version');
  runtimeRoles(config.role);
  fields(config.http, ['host', 'port'], 'http');
  if (!['127.0.0.1', '::1'].includes(config.http.host) || !Number.isInteger(config.http.port) || config.http.port < 0 || config.http.port > 65535) invalid('http');
  fields(config.repository, ['type', 'directory', 'configFile'], 'repository');
  if (config.repository.type === 'file') { absolute(config.repository.directory, 'repository.directory'); if (config.repository.configFile !== undefined) invalid('repository.configFile'); }
  else if (config.repository.type === 'postgres') { absolute(config.repository.configFile, 'repository.configFile'); if (config.repository.directory !== undefined) invalid('repository.directory'); }
  else invalid('repository.type');
  absolute(config.secretsDirectory, 'secretsDirectory'); absolute(config.legacyDirectory, 'legacyDirectory');
  modelSource(config.model, 'model', ['grantsFile', 'sources']);
  if (config.model.grantsFile !== undefined) absolute(config.model.grantsFile, 'model.grantsFile');
  if (config.model.sources !== undefined) {
    if (!Array.isArray(config.model.sources) || config.model.sources.length > 1000) invalid('model.sources');
    const seen = new Set();
    for (const source of config.model.sources) { modelSource(source, 'model.sources', ['id']); if (!validModelSourceId(source.id) || seen.has(source.id)) invalid('model.sources.id'); seen.add(source.id); }
  }
  if (config.wechat !== undefined) {
    fields(config.wechat, ['secretsFile', 'maxAgeMs'], 'wechat'); absolute(config.wechat.secretsFile, 'wechat.secretsFile');
    if (config.wechat.maxAgeMs !== undefined && (!Number.isSafeInteger(config.wechat.maxAgeMs) || config.wechat.maxAgeMs < 1000 || config.wechat.maxAgeMs > 900000)) invalid('wechat.maxAgeMs');
  }
  if (config.credentialDelivery !== undefined) { fields(config.credentialDelivery, ['type', 'directory'], 'credentialDelivery'); if (config.credentialDelivery.type !== 'private-spool') invalid('credentialDelivery.type'); absolute(config.credentialDelivery.directory, 'credentialDelivery.directory'); }
  if (config.queue !== undefined) {
    fields(config.queue, ['intervalMs', 'concurrency', 'wechatDebounceMs'], 'queue');
    const { intervalMs, concurrency, wechatDebounceMs } = config.queue;
    if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32)) invalid('queue.concurrency');
    if (intervalMs !== undefined && (!Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 60000)) invalid('queue.intervalMs');
    if (wechatDebounceMs !== undefined && (!Number.isSafeInteger(wechatDebounceMs) || wechatDebounceMs < 0 || wechatDebounceMs > MAX_WECHAT_DEBOUNCE_MS)) invalid('queue.wechatDebounceMs');
  }
  if (config.reminders !== undefined) {
    fields(config.reminders, ['enabled', 'workerId', 'maxPerTick', 'reconcileIntervalMs'], 'reminders');
    if(config.reminders.reconcileIntervalMs!==undefined&&(!Number.isSafeInteger(config.reminders.reconcileIntervalMs)||config.reminders.reconcileIntervalMs<1000||config.reminders.reconcileIntervalMs>3600000))invalid('reminders.reconcileIntervalMs');
    if (typeof config.reminders.enabled !== 'boolean' || config.reminders.workerId !== undefined && (typeof config.reminders.workerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(config.reminders.workerId)) || config.reminders.maxPerTick !== undefined && (!Number.isInteger(config.reminders.maxPerTick) || config.reminders.maxPerTick < 1 || config.reminders.maxPerTick > 200) || config.reminders.enabled && !config.reminders.workerId) invalid('reminders');
  }
  if (config.briefings !== undefined) {
    fields(config.briefings, ['enabled', 'workerId'], 'briefings');
    if (typeof config.briefings.enabled !== 'boolean' || config.briefings.workerId !== undefined && (typeof config.briefings.workerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(config.briefings.workerId)) || config.briefings.enabled && !config.briefings.workerId) invalid('briefings');
  }
  if (config.memoryDream !== undefined) {
    fields(config.memoryDream, ['enabled', 'localHour'], 'memoryDream');
    const { enabled, localHour } = config.memoryDream;
    if (enabled !== undefined && typeof enabled !== 'boolean') invalid('memoryDream.enabled');
    if (localHour !== undefined && (!Number.isInteger(localHour) || localHour < 0 || localHour > 23)) invalid('memoryDream.localHour');
  }
  if (config.sync !== undefined) { fields(config.sync,['enabled','intervalMs','maxWrites'],'sync'); if(typeof config.sync.enabled!=='boolean'||config.sync.intervalMs!==undefined&&(!Number.isSafeInteger(config.sync.intervalMs)||config.sync.intervalMs<1000||config.sync.intervalMs>3600000)||config.sync.maxWrites!==undefined&&(!Number.isSafeInteger(config.sync.maxWrites)||config.sync.maxWrites<1||config.sync.maxWrites>200)) invalid('sync'); }
  if (config.product !== undefined) { fields(config.product,['usageFile','personalData'],'product');if(config.product.personalData!==undefined){const value=config.product.personalData;fields(value,['exportTtlMs','maxRows','maxBytes','maxActiveExports','previewTtlMs','retention'],'product.personalData');const bounds={exportTtlMs:[60000,3600000],maxRows:[1,100000],maxBytes:[1024,16777216],maxActiveExports:[1,10],previewTtlMs:[60000,1800000]};for(const [key,[min,max]]of Object.entries(bounds))if(value[key]!==undefined&&(!Number.isSafeInteger(value[key])||value[key]<min||value[key]>max))invalid('product.personalData.'+key);if(value.retention!==undefined){fields(value.retention,['retentionDays','backupRetentionDays'],'product.personalData.retention');for(const item of Object.values(value.retention))if(!Number.isSafeInteger(item)||item<1||item>3650)invalid('product.personalData.retention');}} if(config.product.usageFile!==undefined) absolute(config.product.usageFile,'product.usageFile'); }
  if (config.portal !== undefined) {
    fields(config.portal,['enabled','publicUrl','feishuConfigFile','development','timezone','allowSyncEnable','feishuRedirectVerified'],'portal');
    if(config.portal.feishuRedirectVerified!==undefined&&typeof config.portal.feishuRedirectVerified!=='boolean')invalid('portal.feishuRedirectVerified');
    if(typeof config.portal.enabled!=='boolean'||config.portal.development!==undefined&&typeof config.portal.development!=='boolean'||config.portal.allowSyncEnable!==undefined&&typeof config.portal.allowSyncEnable!=='boolean') invalid('portal');
    if(config.portal.enabled){if(!config.product)invalid('portal.product');try{portalAddress(config.portal.publicUrl,config.portal.development);}catch{invalid('portal.publicUrl');}}
    if(config.portal.feishuConfigFile!==undefined)absolute(config.portal.feishuConfigFile,'portal.feishuConfigFile');
    if(config.portal.timezone!==undefined)try{new Intl.DateTimeFormat('en',{timeZone:config.portal.timezone});}catch{invalid('portal.timezone');}
  }
  if(config.hostedCalendar !== undefined) {
    fields(config.hostedCalendar, ['enabled','backendUrl'], 'hostedCalendar');
    if(typeof config.hostedCalendar.enabled !== 'boolean') invalid('hostedCalendar.enabled');
    if(config.hostedCalendar.enabled) {
      if(!config.portal?.enabled) invalid('hostedCalendar.portal');
      let url; try { url = new URL(config.hostedCalendar.backendUrl); } catch { invalid('hostedCalendar.backendUrl'); }
      if(url.protocol !== 'http:' || !['127.0.0.1','[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) invalid('hostedCalendar.backendUrl');
    }
  }
  if(config.operations!==undefined){fields(config.operations,['heartbeatDirectory'],'operations');absolute(config.operations.heartbeatDirectory,'operations.heartbeatDirectory');}
  return structuredClone(config);
}

// CLI只加载用户明确指定的配置，不搜索家目录或生产环境。
export async function loadConfig(filename) { return validateConfig(JSON.parse(await readHostFile(filename))); }

// dotenv仅解析被指定的文件，不写入进程环境，也不复制任何刷新令牌。
export async function modelOptions(config) {
  try {
    modelSource(config, 'model', ['id', 'grantsFile', 'sources']);
    const env = config.envFile ? parse(await readHostFile(config.envFile, { privateFile: true })) : undefined;
    const result = { url: config.url || env?.[config.urlEnv || 'MODEL_BASE_URL'], token: config.tokenFile ? (await readHostFile(config.tokenFile, { privateFile: true, maxBytes: 16384 })).trim() : env[config.tokenEnv || 'MODEL_API_KEY'], timeoutMs: config.timeoutMs };
    modelAddress(result.url, 'model.url');
    if (typeof result.token !== 'string' || result.token.length < 24 || result.token.length > 16384 || /[\x00-\x20\x7f]/.test(result.token)) invalid('model.credentials');
    return result;
  } catch { throw Object.assign(Error('模型来源凭据暂时不可用'), { code: 'MODEL_CREDENTIALS_UNAVAILABLE' }); }
}

// 微信密钥以接收账号分开配置，运行时读取以支持受控轮换。
export function wechatSecretSource(config) {
  return async accountId => {
    if (!config) return undefined;
    const secrets = JSON.parse(await readHostFile(config.secretsFile, { privateFile: true }));
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) invalid('wechat.secrets');
    return Object.hasOwn(secrets, accountId) ? secrets[accountId] : undefined;
  };
}
