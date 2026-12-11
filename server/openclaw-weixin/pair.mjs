// 朋友单独扫码时使用独立状态目录，扫码过程不会登记到主人的网关。
import { open, mkdir, rm, realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { accountFiles, isolatedDirectories, normalizeBot, readConfig, readPrivate, wechatOrigin, wechatSender, writePrivate } from './state.mjs';
import { qrPng } from './qr-png.mjs';

const timeoutMs = 270_000;

// 主人的账号和发送人只用于冲突比对，不复制任何凭据。
async function protectedAccounts(owner) {
  const ids = await readPrivate(path.join(owner, 'openclaw-weixin', 'accounts.json'));
  if (!Array.isArray(ids) || !ids.length) throw Error('OWNER_ROUTE_UNVERIFIED');
  return Promise.all(ids.map(async id => {
    const accountId = normalizeBot(id);
    const current = await readPrivate(accountFiles(owner, accountId).credentials);
    return { accountId, senderId: wechatSender(current?.userId) };
  }));
}

// 官方确认同时包含新 bot、本人微信和凭据，缺失任一字段都不开始接入。
export function resolvePairing(result, protectedRoutes, now = Date.now()) {
  if (!result?.connected) throw Error('PAIRING_INCOMPLETE');
  const accountId = normalizeBot(result.accountId), senderId = wechatSender(result.userId);
  if (protectedRoutes.some(route => route.accountId === accountId || route.senderId === senderId)) throw Error('OWNER_ROUTE_COLLISION');
  if (typeof result.botToken !== 'string' || !/^[\x21-\x7e]{16,8192}$/.test(result.botToken)) throw Error('INVALID_BOT_TOKEN');
  const pairedAt = new Date(now).toISOString();
  return {
    pairing: { accountId, senderId, pairedAt },
    credential: { token: result.botToken, baseUrl: wechatOrigin(result.baseUrl || undefined), userId: senderId, savedAt: pairedAt },
  };
}

// 程序内等待有硬期限，扫码后需要输入 PIN 时也不会无限等待。
function pairingDeadline() {
  let timer;
  return {
    wait: new Promise((_, reject) => { timer = setTimeout(() => reject(Error('PAIRING_TIMEOUT')), timeoutMs); }),
    cancel: () => clearTimeout(timer),
  };
}

// 配对确认之前只写二维码文件，账号记录在所有身份检查通过后提交。
async function run(filename) {
  process.umask(0o077);
  const cfg = await readConfig(filename);
  const { target, owner } = await isolatedDirectories(cfg.stateDirectory, cfg.protectedOwnerStateDirectory);
  const pairingFile = path.join(target, 'pairing.json');
  const indexFile = path.join(target, 'openclaw-weixin', 'accounts.json');
  const lockFile = path.join(target, 'pairing.lock');
  const lock = await open(lockFile, 'wx', 0o600);
  try {
    if (await readPrivate(pairingFile, { missing: true }) || await readPrivate(indexFile, { missing: true })) throw Error('PAIRING_ALREADY_EXISTS');
    await protectedAccounts(owner);
    process.env.OPENCLAW_STATE_DIR = target;
    process.env.OPENCLAW_LOG_LEVEL = 'FATAL';
    const login = await import(pathToFileURL(path.join(cfg.pluginDirectory, 'dist/src/auth/login-qr.js')).href);
    const qr = await login.startWeixinLoginWithQr({ force: true });
    if (!qr?.qrcodeUrl || !qr?.sessionKey) throw Error('QR_FETCH_FAILED');
    await writePrivate(path.join(target, 'pairing.png'), qrPng(qr.qrcodeUrl, cfg.pluginDirectory));
    console.log('NAVI_QR_READY');
    const deadline = pairingDeadline();
    let result;
    try {
      result = await Promise.race([deadline.wait, login.waitForWeixinLogin({ sessionKey: qr.sessionKey, timeoutMs })]);
    } finally { deadline.cancel(); }
    const { pairing, credential } = resolvePairing(result, await protectedAccounts(owner));
    const file = accountFiles(target, pairing.accountId);
    await mkdir(path.dirname(file.credentials), { recursive: true, mode: 0o700 });
    if (await realpath(path.dirname(file.credentials)) !== path.dirname(file.credentials) ||
        (await lstat(path.dirname(file.credentials))).mode & 0o077) throw Error('UNSAFE_ACCOUNT_DIRECTORY');
    await writePrivate(file.credentials, JSON.stringify(credential));
    await writePrivate(indexFile, JSON.stringify([pairing.accountId]));
    await writePrivate(pairingFile, JSON.stringify(pairing));
    console.log('NAVI_PAIRING_VERIFIED');
  } finally {
    await lock.close();
    await rm(lockFile, { force: true });
  }
}

// 外部错误只写固定标签和原因代码，不能透出私有路径或官方响应正文。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await run(process.argv[2]).then(() => 0, error => {
    const reason = /^(?:[A-Z][A-Z_]{2,48})$/.test(error.message) ? error.message : 'PAIRING_FAILED';
    console.error('NAVI_PAIRING_FAILED ' + reason);
    return 1;
  }));
}
