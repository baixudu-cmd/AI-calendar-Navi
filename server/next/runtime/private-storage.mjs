// 宿主加密仓库按个人范围生成键；私有验证凭据只进入受限目录，不通过API返回。
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { createServerSecretStore } from '../../secure-store.mjs';

// 明确验证个人范围，避免未经核对的任意对象碰撞加密存储槽。
function secretKey(scope, key) {
  if (!scope || Object.keys(scope).some(name => !['tenantId', 'userId'].includes(name)) || typeof key !== 'string' || !key || key.length > 400) throw Error('账户秘密归属无效');
  for (const name of ['tenantId', 'userId']) if (typeof scope[name] !== 'string' || !scope[name] || scope[name].length > 200) throw Error('账户秘密归属无效');
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.userId, key])).digest('hex');
}

// 同一密钥仓库的跨进程更新持锁；原加密格式和原子替换保持不变。
export async function createScopedSecretStore(directory) {
  const store = await createServerSecretStore(directory);
  return {
    get: (scope, key) => store.get(secretKey(scope, key)),
    async set(scope, key, value, options = {}) {
      const id = secretKey(scope, key);
      const release = await lockfile.lock(directory, { realpath: true, lockfilePath: path.join(directory, '.navi-secrets.lock'), retries: { retries: 100, minTimeout: 10, maxTimeout: 100 } });
      try { await store.set(id, value, options); } finally { await release(); }
    },
  };
}

// 目录逐级拒绝软链接，凭据临时投递也不能落入其他服务的数据目录。
async function privateDirectory(directory) {
  if (!path.isAbsolute(directory || '')) throw Error('私有投递目录需要绝对路径');
  let current = path.parse(directory).root;
  for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { const info = await fs.lstat(current); if (info.isSymbolicLink() || !info.isDirectory()) throw Error('私有投递目录无效'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try { await fs.mkdir(current, { mode: 0o700 }); } catch (created) { if (created.code !== 'EEXIST') throw created; }
      const actual = await fs.lstat(current); if (actual.isSymbolicLink() || !actual.isDirectory()) throw Error('私有投递目录无效');
    }
  }
  const info = await fs.lstat(directory);
  if (info.mode & 0o077) throw Error('私有投递目录权限需要700');
}

// 此处只把凭据交给服务器管理员，不声称已经向用户发送验证邮件。
export function createPrivateCredentialDelivery(directory) {
  return async issued => {
    await privateDirectory(directory);
    const filename = path.join(directory, randomUUID() + '.json');
    const handle = await fs.open(filename, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify({ ...issued, delivery: 'private-spool', deliveredToUser: false }), 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
  };
}
