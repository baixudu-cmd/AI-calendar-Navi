// 独立微信扫码完成后，把经微信确认的账号加入 Navi，保留原微信索引、凭据和提醒。
import { readFile, lstat, open, rename, symlink, readlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { loadConfig, readHostFile } from '../next/runtime/config.mjs';
import { createPostgresRepository } from '../next/persistence/postgres.mjs';
import { createIdentityService } from '../next/identity/index.mjs';
import { id, token } from '../next/identity/validation.mjs';

const identityScope = { tenantId: 'identity-management', userId: 'identity-service' };

// 根目录和凭据都是管理员在命令行提供的文件，程序只输出固定状态。
async function privateJson(filename) {
  return JSON.parse(await readHostFile(filename, { privateFile: true, maxBytes: 65536 }));
}

// 私有文件先落盘再替换，失败不覆盖旧版本。
async function replaceJson(filename, value) {
  const temp = filename + '.next-' + randomUUID();
  const file = await open(temp, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8'); await file.sync(); }
  finally { await file.close(); }
  await rename(temp, filename);
}

// 只增加朋友独有文件的引用，原账号文件和微信索引不会写入。
async function exposeFriendFile(filename, source) {
  try { await symlink(source, filename); }
  catch (error) { if (error.code !== 'EEXIST' || await readlink(filename) !== source) throw Error('微信通道文件已经占用'); }
}

// 原主人的身份由本机已存在的唯一微信索引和持久化绑定共同确认。
async function ownerBinding(repository, identity, accountId) {
  const matches = [];
  let cursor = 0;
  for (let page = 0; page < 50; page++) {
    const rows = await repository.list(identityScope, 'identity_bindings', { limit: 200, afterSequence: cursor });
    for (const row of rows) {
      const data = row.data;
      if (data.provider !== 'wechat' || data.receivingAccountId !== accountId || data.status !== 'active') continue;
      const scope = { tenantId: data.tenantId, userId: data.userId }, authorization = { kind: 'wechat', id: row.id };
      try { if ((await identity.assertStoredScope(scope, { authorization })).role === 'owner') matches.push({ scope, authorization, sender: data.platformUserId }); }
      catch (error) { if (error.code !== 'unauthorized') throw error; }
    }
    if (rows.length < 200) {
      if (matches.length !== 1) throw Error('未能确认现有 Navi 拥有者');
      return matches[0];
    }
    cursor = rows.at(-1).sequence;
  }
  throw Error('未能完整核对微信绑定');
}

// 核对唯一在用的旧通道，不需要朋友已经扫码。
async function deployment(configFile, hostFile, stateDirectory) {
  if (![configFile, hostFile, stateDirectory].every(value => typeof value === 'string' && path.isAbsolute(value))) {
    throw Error('启动参数无效');
  }
  const root = await lstat(stateDirectory);
  if (!root.isDirectory() || root.isSymbolicLink() || root.mode & 0o077) throw Error('独立通道目录必须为私有目录');
  const runtime = await loadConfig(configFile), host = await privateJson(hostFile);
  const ownerState = path.join(host.openclaw.home, 'openclaw-weixin');
  const existing = JSON.parse(await readFile(path.join(ownerState, 'accounts.json'), 'utf8'));
  if (!Array.isArray(existing) || existing.length !== 1) throw Error('未能确定原微信通道');
  const ownerAccountId = id(existing[0]);
  return { runtime, ownerState, ownerAccountId };
}

// 用完即关闭连接，接入程序不启动业务或提醒工作者。
async function withIdentity(runtime, action) {
  const database = await privateJson(runtime.repository.configFile);
  const pool = new Pool({ ...database, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const repository = createPostgresRepository({ pool });
    return await action(repository, createIdentityService({ repository }));
  } finally { await pool.end(); }
}

// 连通、签名与提醒都按确定的账号登记，扫码之前不会写入身份库。
async function activate(configFile, hostFile, stateDirectory, mode) {
  const { runtime, ownerState, ownerAccountId } = await deployment(configFile, hostFile, stateDirectory);
  if (mode === '--check') {
    await withIdentity(runtime, (repository, identity) => ownerBinding(repository, identity, ownerAccountId));
    console.log('NAVI_FRIEND_CHANNEL_PREFLIGHT_OK');
    return;
  }
  if (mode !== undefined) throw Error('启动参数无效');
  const pairing = await privateJson(path.join(stateDirectory, 'pairing.json'));
  const setup = await privateJson(path.join(stateDirectory, 'invite.json'));
  const receivingAccountId = id(pairing.accountId), platformUserId = id(pairing.senderId);
  const pairedAt = Date.parse(pairing.pairedAt);
  if (receivingAccountId === ownerAccountId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]*$/.test(receivingAccountId) ||
      !Number.isFinite(pairedAt) || Math.abs(Date.now() - pairedAt) > 86400000 ||
      !/^[a-f0-9]{64}$/.test(setup.channelSecret)) throw Error('扫码结果需要重新确认');
  const invitationToken = token(setup.invitationToken);

  const secretsFile = runtime.wechat.secretsFile;
  const secretText = await readHostFile(secretsFile, { privateFile: true });
  const secrets = JSON.parse(secretText);
  if (typeof secrets[ownerAccountId] !== 'string' || secrets[ownerAccountId].length < 24 ||
      Object.hasOwn(secrets, receivingAccountId) && secrets[receivingAccountId] !== setup.channelSecret) {
    throw Error('现有微信签名配置与独立通道不匹配');
  }
  const safeAccount = path.join(stateDirectory, 'openclaw-weixin', 'accounts', receivingAccountId + '.json');
  const safeContext = path.join(stateDirectory, 'openclaw-weixin', 'accounts', receivingAccountId + '.context-tokens.json');
  const account = await privateJson(safeAccount);
  if (!account.token || account.userId !== undefined && account.userId !== platformUserId) throw Error('扫码账号与凭据不匹配');

  await withIdentity(runtime, async (repository, identity) => {
    const owner = await ownerBinding(repository, identity, ownerAccountId);
    if (owner.sender === platformUserId) throw Error('请由朋友使用自己的微信扫码');
    await identity.createPairedWechatInvitationForScope(owner.scope, { receivingAccountId, platformUserId, invitationToken }, { authorization: owner.authorization });
  });

  const ownerAccounts = path.join(ownerState, 'accounts');
  await exposeFriendFile(path.join(ownerAccounts, receivingAccountId + '.json'), safeAccount);
  await exposeFriendFile(path.join(ownerAccounts, receivingAccountId + '.context-tokens.json'), safeContext);
  if (!Object.hasOwn(secrets, receivingAccountId)) {
    if (await readHostFile(secretsFile, { privateFile: true }) !== secretText) throw Error('现有签名配置刚有变化，需重新核对');
    await replaceJson(secretsFile, { ...secrets, [receivingAccountId]: setup.channelSecret });
  }
  console.log('NAVI_FRIEND_CHANNEL_ACTIVE');
}

activate(...process.argv.slice(2)).catch(() => { console.error('NAVI_FRIEND_CHANNEL_ACTIVATION_FAILED'); process.exitCode = 1; });
