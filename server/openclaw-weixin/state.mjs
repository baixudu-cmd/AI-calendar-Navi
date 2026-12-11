// 私有文件和受信账号字段，供配对及接收进程共同使用。
import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// 私有状态只能用绝对路径，禁止控制字符。
function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw Error('INVALID_PATH');
  return path.resolve(value);
}

// 配对生成的账号、发送人必须是腾讯已知的 iLink 标识。
export function normalizeBot(value) {
  if (typeof value !== 'string') throw Error('INVALID_BOT_ID');
  const match = /^([a-z0-9]{4,96})(?:@im\.bot|-im-bot)$/i.exec(value);
  if (!match) throw Error('INVALID_BOT_ID');
  return `${match[1].toLowerCase()}-im-bot`;
}

// 消息侧发送人原文参与身份核对，保留原始大小写。
export function wechatSender(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_]{4,96}@im\.wechat$/.test(value)) throw Error('INVALID_SENDER_ID');
  return value;
}

// 凭据只有机会发送到官方 iLink HTTPS 地址。
export function wechatOrigin(value = 'https://ilinkai.weixin.qq.com') {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !/^ilinkai(?:-[a-z0-9]+)?\.weixin\.qq\.com$/.test(url.hostname) || url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('INVALID_WECHAT_ORIGIN');
  return url.origin;
}

// 文件读取不跟随软链接，只接受当前进程用户可读的私有普通文件。
export async function readPrivate(filename, { missing = false, maxBytes = 2 * 1024 * 1024 } = {}) {
  let handle;
  try { handle = await open(absolute(filename), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (missing && error.code === 'ENOENT') return undefined; throw error; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.mode & 0o077 || info.size > maxBytes) throw Error('UNSAFE_PRIVATE_FILE');
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}

// 同目录原子切换，进程中断时只留下不会被读取的临时文件。
export async function writePrivate(filename, value) {
  filename = absolute(filename);
  const pending = `${filename}.${randomUUID()}.tmp`;
  try {
    const handle = await open(pending, 'wx', 0o600);
    try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); }
    await rename(pending, filename);
    const directory = await open(path.dirname(filename), constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(pending, { force: true }); }
}

// 为待配对账号创建私有目录，禁止和现有账号状态目录重合或嵌套。
export async function isolatedDirectories(stateDirectory, protectedOwnerStateDirectory, { create = true } = {}) {
  const owner = await realpath(absolute(protectedOwnerStateDirectory));
  const isolated = absolute(stateDirectory);
  const parent = await realpath(path.dirname(isolated));
  const target = path.join(parent, path.basename(isolated));
  if (target === owner || target.startsWith(owner + path.sep) || owner.startsWith(target + path.sep)) throw Error('OWNER_PATH_OVERLAP');
  if (create) {
    try { await mkdir(target, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const current = await lstat(target);
  if (!current.isDirectory() || current.isSymbolicLink() || current.mode & 0o077 || await realpath(target) !== target) throw Error('UNSAFE_STATE_DIRECTORY');
  return { target, owner };
}

// 固定格式的隔离配置不会接受聊天内容提供的路径或地址。
export async function readConfig(filename) {
  const cfg = await readPrivate(filename, { maxBytes: 16 * 1024 });
  if (!cfg || cfg.version !== 1 || !cfg.bridgeOptions || typeof cfg.bridgeOptions !== 'object') throw Error('INVALID_CONFIG');
  for (const key of ['pluginDirectory', 'stateDirectory', 'bridgeModule', 'protectedOwnerStateDirectory']) absolute(cfg[key]);
  for (const key of ['legacyDirectory', 'wechatSecretsFile', 'journalPath']) absolute(cfg.bridgeOptions[key]);
  if (!path.resolve(cfg.bridgeOptions.journalPath).startsWith(path.resolve(cfg.stateDirectory) + path.sep)) throw Error('BRIDGE_JOURNAL_OUTSIDE_STATE');
  return cfg;
}

// 微信 iLink 文件按官方接入插件的命名读取，保留给现有提醒服务使用。
export function accountFiles(directory, accountId) {
  accountId = normalizeBot(accountId);
  const base = path.join(directory, 'openclaw-weixin', 'accounts', accountId);
  return { credentials: `${base}.json`, context: `${base}.context-tokens.json` };
}
