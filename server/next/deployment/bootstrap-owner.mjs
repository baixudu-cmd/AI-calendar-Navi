// 从既有服务器受信授权和唯一微信绑定建立首位候选用户，不启动HTTP、模型、日历或提醒工作者。
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { Pool } from 'pg';
import { createFileRepository, createPostgresRepository } from '../persistence/index.mjs';
import { createIdentityService } from '../identity/index.mjs';
import { email, id, name } from '../identity/validation.mjs';
import { digest, verifyPassword } from '../identity/crypto.mjs';
import { createWechatVerifier, signWechatEnvelope } from '../channels/wechat.mjs';
import { loadConfig, readHostFile, wechatSecretSource } from '../runtime/config.mjs';
import { trackIdentity } from '../runtime/queue.mjs';

const MANAGEMENT_SCOPE = Object.freeze({ tenantId: 'identity-management', userId: 'identity-service' });
const BOOTSTRAP_COLLECTION = 'identity_bootstrap';
const RECEIPT_NAME = 'owner-bootstrap.json';

// 错误不包含邮箱、账号、令牌或底层数据库异常。
export class BootstrapError extends Error {
  constructor(code) { super('首位用户建立未完成，请核对受限执行记录。'); this.name = 'BootstrapError'; this.code = code; }
}

// 摘要只用于重复运行时核对来源，不作为登录凭据。
function hash(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
// JSONB可能重排对象键，个人归属按明确字段比较，不能比较JSON属性顺序。
function sameScope(first, second) { return !!first && !!second && first.tenantId === second.tenantId && first.userId === second.userId; }
// 私有输入路径必须明确填写，命令行不能携带原始密码或授权。
function absolute(value) { if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new BootstrapError('INVALID_PATH'); return path.resolve(value); }
// 文件级符号链接、公开权限和超大输入不能作为管理员凭据来源。
async function privateBuffer(filename, maxBytes) {
  const handle = await fs.open(absolute(filename), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!info.isFile() || info.mode & 0o077 || info.size > maxBytes || uid !== undefined && uid !== 0 && info.uid !== uid) throw new BootstrapError('PRIVATE_FILE_REQUIRED');
    return await handle.readFile();
  } finally { await handle.close(); }
}
// JSON错误保持有限分类，不回显任何原文。
async function privateJson(filename, maxBytes = 1024 * 1024) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await privateBuffer(filename, maxBytes))); }
  catch (error) { if (error instanceof BootstrapError || error.code === 'ENOENT') throw error; throw new BootstrapError('INVALID_PRIVATE_DOCUMENT'); }
}

// 只提取已验证profile元数据；账户仓库始终只读，不调用会创建密钥的SecretStore工厂。
async function authorizedProfile(directory) {
  const root = await fs.realpath(absolute(directory));
  const key = await privateBuffer(path.join(root, 'account-key.bin'), 32);
  let plaintext;
  try {
    if (key.length !== 32) throw new BootstrapError('INVALID_AUTHORIZED_STORE');
    const encrypted = await privateBuffer(path.join(root, 'accounts.enc'), 16 * 1024 * 1024);
    if (encrypted.length < 29) throw new BootstrapError('INVALID_AUTHORIZED_STORE');
    const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12));
    decipher.setAuthTag(encrypted.subarray(12, 28));
    plaintext = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]);
    const values = JSON.parse(plaintext.toString('utf8')), entry = values['chatgpt-session'];
    const metadata = { profile: { id: entry?.profile?.id, email: entry?.profile?.email, name: entry?.profile?.name }, issuer: entry?.issuer, expiresAt: entry?.expiresAt };
    if (typeof metadata.profile.id !== 'string' || !metadata.profile.id.trim() || metadata.profile.id.length > 500 || metadata.issuer !== 'https://auth.openai.com' || !Number.isSafeInteger(metadata.expiresAt) || metadata.expiresAt < 1) throw new BootstrapError('UNVERIFIED_AUTHORIZED_PROFILE');
    metadata.profile.email = email(metadata.profile.email);
    metadata.profile.name = name(metadata.profile.name, metadata.profile.email.split('@')[0]);
    return metadata;
  } catch (error) { if (error instanceof BootstrapError) throw error; throw new BootstrapError('INVALID_AUTHORIZED_STORE'); }
  finally { key.fill(0); plaintext?.fill(0); }
}

// 唯一账号、主动发送目标与context-token文件唯一键相同，才认定这次单用户接管。
async function channelOwner(manifest) {
  const owner = manifest?.ownership;
  if (manifest?.version !== 1 || !owner || ![owner.accounts, owner.targets, owner.calendars, owner.registeredAccountIds].every(items => Array.isArray(items) && items.length === 1)) throw new BootstrapError('AMBIGUOUS_LEGACY_OWNER');
  const receivingAccountId = id(owner.accounts[0]), platformUserId = id(owner.targets[0]), calendarId = owner.calendars[0];
  if (owner.registeredAccountIds[0] !== receivingAccountId || typeof calendarId !== 'string' || !calendarId.trim()) throw new BootstrapError('AMBIGUOUS_LEGACY_OWNER');
  for (const profile of manifest.profiles || []) for (const [key, expected] of [['PROACTIVE_WECHAT_ACCOUNT_ID', receivingAccountId], ['PROACTIVE_WECHAT_TARGET', platformUserId], ['FEISHU_MAIN_CALENDAR_ID', calendarId]]) if (profile?.env?.[key] !== undefined && profile.env[key] !== expected) throw new BootstrapError('LEGACY_TARGET_CONFLICT');
  const directory = absolute(owner.accountDirectory), filename = path.join(directory, receivingAccountId + '.context-tokens.json');
  const context = await privateJson(filename, 4 * 1024 * 1024);
  // 此处只比较键；上下文令牌的值不进入任何输出、仓库或执行回执。
  if (!context || typeof context !== 'object' || Array.isArray(context) || Object.keys(context).length !== 1 || Object.keys(context)[0] !== platformUserId) throw new BootstrapError('AMBIGUOUS_WECHAT_TARGET');
  return { receivingAccountId, platformUserId, calendarId, legacyRoot: absolute(manifest.legacyRoot) };
}

// 仅装配仓库；不初始化数据库结构，不创建Runtime或读取模型凭据。
async function openRepository(configuration) {
  if (configuration.type === 'file') return { repository: createFileRepository({ directory: configuration.directory }), close: async () => {} };
  const value = await privateJson(configuration.configFile), allowed = ['host', 'port', 'user', 'database', 'password', 'ssl', 'max'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)) || ['host', 'user', 'database', 'password'].some(key => typeof value[key] !== 'string' || !value[key]) || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw new BootstrapError('INVALID_DATABASE_CONFIG');
  const pool = new Pool({ ...value, max: 2, connectionTimeoutMillis: 5000, idleTimeoutMillis: 1000 });
  pool.on('error', () => {});
  return { repository: createPostgresRepository({ pool }), close: () => pool.end() };
}

// 先解析已存在的祖先，识别尚未创建目录最终会落到哪个实际位置。
async function projectedPath(directory) {
  let ancestor = absolute(directory), suffix = [];
  for (;;) {
    try { ancestor = await fs.realpath(ancestor); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor); }
  }
  return path.join(ancestor, ...suffix);
}
// 新目录在创建前也检查实际位置，拒绝路径别名把候选写入导向旧服务。
async function outputDirectory(directory, forbidden) {
  directory = absolute(directory);
  const projected = await projectedPath(directory);
  for (const root of forbidden) if (projected === root || projected.startsWith(root + path.sep)) throw new BootstrapError('OUTPUT_OVERLAPS_LEGACY');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const actual = await fs.realpath(directory), info = await fs.lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory() || info.mode & 0o077) throw new BootstrapError('PRIVATE_DIRECTORY_REQUIRED');
  for (const root of forbidden) if (actual === root || actual.startsWith(root + path.sep)) throw new BootstrapError('OUTPUT_OVERLAPS_LEGACY');
  return actual;
}

// 受限回执先落盘再执行注册，进程中断后仍保留本次随机密码和来源核对依据。
async function saveReceipt(filename, receipt) {
  try { if ((await fs.lstat(filename)).isSymbolicLink()) throw new BootstrapError('PRIVATE_FILE_REQUIRED'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = filename + '.pending-' + randomUUID(), handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(JSON.stringify(receipt, null, 2) + '\n', 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, filename);
  const directory = await fs.open(path.dirname(filename), constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}

// 本地回执与仓库中的单例记录必须属于同次执行，不能换个目录重新建立首位用户。
async function claim(repository, receipt) {
  return repository.transaction(MANAGEMENT_SCOPE, async tx => {
    const current = await tx.get(BOOTSTRAP_COLLECTION, 'owner');
    if (current) {
      if (current.data.runId !== receipt.runId || ['profileHash', 'channelHash', 'repositoryHash'].some(key => current.data[key] !== receipt[key])) throw new BootstrapError('BOOTSTRAP_RECEIPT_CONFLICT');
      return current;
    }
    let cursor = 0, preexistingUserCount = 0, complete = false;
    for (let page = 0; page < 50; page++) {
      const users = await tx.list('identity_users', { afterSequence: cursor, limit: 200 });
      preexistingUserCount += users.length;
      if (users.length < 200) { complete = true; break; }
      cursor = users.at(-1).sequence;
    }
    if (!complete) throw new BootstrapError('BOOTSTRAP_USER_BUDGET');
    return tx.put(BOOTSTRAP_COLLECTION, 'owner', { runId: receipt.runId, profileHash: receipt.profileHash, channelHash: receipt.channelHash, repositoryHash: receipt.repositoryHash, status: 'prepared', createdAt: receipt.createdAt, preexistingUsersPresent: preexistingUserCount > 0, preexistingUserCount });
  });
}

// 未保存注册结果时只允许凭本次随机密码恢复自己的记录，不验证或接管其他现存用户。
async function recoverRegistration(repository, receipt) {
  const index = await repository.read(MANAGEMENT_SCOPE, 'identity_emails', digest(receipt.profile.email));
  if (!index) return undefined;
  const user = await repository.read(MANAGEMENT_SCOPE, 'identity_users', index.data.userId);
  if (!user || user.data.email !== receipt.profile.email || receipt.userId && receipt.userId !== user.id || !await verifyPassword(receipt.password, user.data.passwordHash)) throw new BootstrapError('EXISTING_USER_CONFLICT');
  return user;
}

// 返回给终端的字段只包含摘要、状态和非秘密scope，不包含邮箱、微信原值或密码。
function summary(receipt, replayed) {
  return { ok: true, replayed, profileHash: receipt.profileHash, channelHash: receipt.channelHash, scope: receipt.scope, bindingId: receipt.bindingId, ownerBindingVerified: true, temporarySessionRetained: false, preexistingUsersPresent: receipt.preexistingUsersPresent === true, preexistingUserCount: receipt.preexistingUserCount || 0 };
}

// 管理员显式运行本入口才建立用户；导入模块本身不发起任何读写。
export async function bootstrapOwner({ runtimeConfig, legacyManifest, authorizedStore, outputDirectory: output }, { now = Date.now } = {}) {
  runtimeConfig = absolute(runtimeConfig); legacyManifest = absolute(legacyManifest); authorizedStore = absolute(authorizedStore);
  const config = await loadConfig(runtimeConfig), manifest = await privateJson(legacyManifest, 4 * 1024 * 1024);
  const metadata = await authorizedProfile(authorizedStore), channel = await channelOwner(manifest);
  const secrets = wechatSecretSource(config.wechat), channelSecret = await secrets(channel.receivingAccountId);
  if (typeof channelSecret !== 'string' || channelSecret.length < 24) throw new BootstrapError('WECHAT_SECRET_REQUIRED');
  const profileHash = hash([metadata.issuer, metadata.profile.id, metadata.profile.email]), channelHash = hash([channel.receivingAccountId, channel.platformUserId, channel.calendarId]), repositoryHash = hash([config.repository.type, config.repository.directory || config.repository.configFile]);
  const forbidden = [await fs.realpath(authorizedStore), await fs.realpath(channel.legacyRoot)];
  if (config.repository.type === 'file') {
    const candidate = await projectedPath(config.repository.directory);
    if (forbidden.some(root => candidate === root || candidate.startsWith(root + path.sep))) throw new BootstrapError('REPOSITORY_OVERLAPS_LEGACY');
  }
  const destination = await outputDirectory(output, forbidden);
  const receiptFile = path.join(destination, RECEIPT_NAME), release = await lockfile.lock(destination, { realpath: true, lockfilePath: path.join(destination, '.owner-bootstrap.lock'), retries: 0 });
  let owned, sessionToken;
  try {
    let receipt;
    try { receipt = await privateJson(receiptFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (receipt && (receipt.version !== 1 || !['prepared', 'registered', 'bound', 'complete'].includes(receipt.status) || receipt.profileHash !== profileHash || receipt.channelHash !== channelHash || receipt.repositoryHash !== repositoryHash || receipt.profile?.id !== metadata.profile.id || receipt.profile?.email !== metadata.profile.email || hash([receipt.channel?.receivingAccountId, receipt.channel?.platformUserId, receipt.channel?.calendarId]) !== channelHash || !/^[A-Za-z0-9_-]{48}$/.test(receipt.password || '') || !/^[a-f0-9-]{36}$/.test(receipt.runId || ''))) throw new BootstrapError('BOOTSTRAP_RECEIPT_CONFLICT');
    owned = await openRepository(config.repository);
    const { repository } = owned;
    const marker = await repository.read(MANAGEMENT_SCOPE, BOOTSTRAP_COLLECTION, 'owner');
    if (!receipt && marker) throw new BootstrapError('BOOTSTRAP_RECEIPT_REQUIRED');
    if (!receipt) {
      receipt = { version: 1, runId: randomUUID(), status: 'prepared', profileHash, channelHash, repositoryHash, profile: metadata.profile, authorization: { issuer: metadata.issuer, expiresAt: metadata.expiresAt }, channel: { receivingAccountId: channel.receivingAccountId, platformUserId: channel.platformUserId, calendarId: channel.calendarId }, password: randomBytes(36).toString('base64url'), createdAt: now() };
      await saveReceipt(receiptFile, receipt);
    }
    const claimed = await claim(repository, receipt);
    receipt.preexistingUsersPresent = claimed.data.preexistingUsersPresent === true;
    receipt.preexistingUserCount = claimed.data.preexistingUserCount || 0;
    let identity;
    identity = trackIdentity(createIdentityService({ repository, now, verifyWechatEnvelope: createWechatVerifier({ secrets, clock: now, maxAgeMs: config.wechat?.maxAgeMs }), onCredentialIssued: async issued => {
      if (issued.kind !== 'verify' || issued.email !== metadata.profile.email) throw new BootstrapError('UNEXPECTED_VERIFICATION');
      // 来源是管理员指定的既有服务器受信授权，不发送邮件，也不持久化一次性验证令牌。
      await identity.verifyEmail({ token: issued.token, clientKey: 'owner-bootstrap' });
    } }), repository);
    const envelope = () => signWechatEnvelope({ receivingAccountId: channel.receivingAccountId, platformUserId: channel.platformUserId, conversationId: 'default', messageId: 'owner-bootstrap:' + receipt.runId, text: '绑定日程助手', timestamp: now() }, channelSecret);
    if (receipt.status === 'complete') {
      if (marker?.data.status !== 'complete' || !sameScope(marker.data.scope, receipt.scope) || marker.data.bindingId !== receipt.bindingId) throw new BootstrapError('BOOTSTRAP_RECEIPT_CONFLICT');
      const principal = await identity.resolveWechat({ envelope: envelope() });
      if (!sameScope(principal.scope, receipt.scope) || principal.bindingId !== receipt.bindingId) throw new BootstrapError('BOOTSTRAP_BINDING_CHANGED');
      return summary(receipt, true);
    }
    const existing = await recoverRegistration(repository, receipt);
    if (!existing) {
      const registered = await identity.register({ email: metadata.profile.email, password: receipt.password, displayName: metadata.profile.name, clientKey: 'owner-bootstrap' });
      receipt.userId = registered.userId;
    } else {
      receipt.userId = existing.id;
      if (!existing.data.emailVerified) await identity.requestVerification({ email: metadata.profile.email, clientKey: 'owner-bootstrap' });
    }
    receipt.status = 'registered'; await saveReceipt(receiptFile, receipt);
    const session = await identity.login({ email: metadata.profile.email, password: receipt.password, clientKey: 'owner-bootstrap' });
    sessionToken = session.token; receipt.scope = session.scope;
    const bindings = (await identity.listWechatBindings({ token: sessionToken })).items;
    const current = bindings.find(item => item.receivingAccountId === channel.receivingAccountId && item.platformUserId === channel.platformUserId);
    if (current) receipt.bindingId = current.bindingId;
    else {
      if (bindings.length) throw new BootstrapError('BOOTSTRAP_BINDING_CHANGED');
      const proposed = await identity.beginWechatBinding({ token: sessionToken, receivingAccountId: channel.receivingAccountId, platformUserId: channel.platformUserId });
      const bound = await identity.claimWechatBinding({ bindingToken: proposed.bindingToken, envelope: envelope() });
      receipt.bindingId = bound.bindingId;
    }
    const principal = await identity.resolveWechat({ envelope: envelope() });
    if (!sameScope(principal.scope, receipt.scope) || principal.bindingId !== receipt.bindingId) throw new BootstrapError('BOOTSTRAP_BINDING_CHANGED');
    receipt.status = 'bound'; await saveReceipt(receiptFile, receipt);
    await identity.logout({ token: sessionToken }); sessionToken = undefined;
    await repository.transaction(MANAGEMENT_SCOPE, async tx => {
      const current = await tx.get(BOOTSTRAP_COLLECTION, 'owner');
      if (current?.data.runId !== receipt.runId) throw new BootstrapError('BOOTSTRAP_RECEIPT_CONFLICT');
      await tx.put(BOOTSTRAP_COLLECTION, 'owner', { ...current.data, status: 'complete', scope: receipt.scope, bindingId: receipt.bindingId, completedAt: now() }, { expectedRevision: current.revision });
    });
    receipt.status = 'complete'; receipt.completedAt = now(); await saveReceipt(receiptFile, receipt);
    return summary(receipt, false);
  } finally {
    try {
      if (sessionToken && owned) {
        const cleanup = createIdentityService({ repository: owned.repository, now });
        await cleanup.logout({ token: sessionToken });
      }
    } finally { try { await owned?.close(); } finally { await release(); } }
  }
}

// 命令行打印固定分类，原始私有输入和系统异常不进入终端。
async function main() {
  try {
    const values = {};
    for (let index = 2; index < process.argv.length; index += 2) { const key = process.argv[index], value = process.argv[index + 1]; if (!['--runtime-config', '--legacy-manifest', '--authorized-store', '--output-directory'].includes(key) || typeof value !== 'string') throw new BootstrapError('INVALID_ARGUMENT'); values[key] = value; }
    const result = await bootstrapOwner({ runtimeConfig: values['--runtime-config'], legacyManifest: values['--legacy-manifest'], authorizedStore: values['--authorized-store'], outputDirectory: values['--output-directory'] });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) { process.stderr.write(JSON.stringify({ ok: false, code: error instanceof BootstrapError ? error.code : 'BOOTSTRAP_FAILED', message: '首位用户建立未完成；请保留受限执行记录后核对。' }) + '\n'); process.exitCode = 1; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
