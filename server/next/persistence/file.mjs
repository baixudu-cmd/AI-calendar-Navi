// 文件仓库只保存自己的范围快照；跨实例持锁后原子替换，不删除历史或业务文件。
import { mkdir, lstat, realpath, open, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, parse, join, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { normalizeScope, scopeKey, createScopeQueue, emptySnapshot, snapshotTransaction, validateSnapshot, RepositoryError } from './shared.mjs';

// 逐级检查配置路径，先拒绝链接再创建不存在的目录。
async function assertNoLinks(path) {
  const root = parse(path).root; let current = root;
  for (const component of path.slice(root.length).split('/').filter(Boolean)) {
    current = join(current, component);
    try { if ((await lstat(current)).isSymbolicLink()) throw new RepositoryError('SYMLINK_REJECTED', '仓库路径不能使用符号链接。'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
  }
}
// 文件不存在可以作为空范围，符号链接或非普通文件不能作为状态来源。
async function safeFile(path, maxBytes) {
  let file;
  try {
    await assertNoLinks(path);
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > maxBytes) throw new RepositoryError('INVALID_SNAPSHOT_FILE', '仓库快照文件类型或大小无效。');
    return await file.readFile('utf8');
  } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  finally { await file?.close(); }
}
// 初始化只建立候选目录，不加载或迁移其他位置的状态。
export function createFileRepository({ directory, maxBytes = 64 * 1024 * 1024 } = {}) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || !Number.isSafeInteger(maxBytes) || maxBytes < 1024) throw new RepositoryError('INVALID_DIRECTORY', '仓库需要独立的绝对目录。');
  directory = resolve(directory); const serial = createScopeQueue(); let initialized;
  const ready = () => initialized ??= (async () => {
    await assertNoLinks(directory); await mkdir(directory, { recursive: true, mode: 0o700 });
    const actual = await realpath(directory), info = await lstat(directory);
    if (actual !== directory || !info.isDirectory()) throw new RepositoryError('INVALID_DIRECTORY', '仓库目录不可用。');
    return { dev: info.dev, ino: info.ino };
  })();
  const validateDirectory = async () => {
    const expected = await ready(); await assertNoLinks(directory); const actual = await lstat(directory);
    if (actual.dev !== expected.dev || actual.ino !== expected.ino || !actual.isDirectory()) throw new RepositoryError('DIRECTORY_CHANGED', '仓库目录已经变化，停止读写。');
  };
  const filename = scope => join(directory, createHash('sha256').update(scopeKey(scope)).digest('hex') + '.json');
  const readSnapshot = async scope => {
    await validateDirectory(); const text = await safeFile(filename(scope), maxBytes); if (text === undefined) return emptySnapshot();
    try { const parsed = JSON.parse(text); if (scopeKey(parsed.scope) !== scopeKey(scope)) throw new Error('scope mismatch'); return validateSnapshot(parsed); }
    catch (error) { throw new RepositoryError('CORRUPT_SNAPSHOT', '仓库快照损坏或范围不符，未覆盖原文件。'); }
  };
  const writeSnapshot = async (scope, snapshot, assertOwned) => {
    await validateDirectory(); const target = filename(scope), temporary = target + '.pending-' + randomUUID();
    const data = JSON.stringify({ ...snapshot, scope: normalizeScope(scope) });
    if (Buffer.byteLength(data) > maxBytes) throw new RepositoryError('SNAPSHOT_TOO_LARGE', '仓库快照超出容量限制。');
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(data, 'utf8'); await file.sync(); } finally { await file.close(); }
    await validateDirectory(); await assertNoLinks(target); await assertOwned();
    await rename(temporary, target);
    const folder = await open(directory, constants.O_RDONLY); try { await folder.sync(); } finally { await folder.close(); }
  };
  return {
    async read(scope, collection, id) { const state = snapshotTransaction(await readSnapshot(normalizeScope(scope))); try { return await state.tx.get(collection,id); } finally { state.close(); } },
    async list(scope, collection, options) { const state = snapshotTransaction(await readSnapshot(normalizeScope(scope))); try { return await state.tx.list(collection,options); } finally { state.close(); } },
    async transaction(scope, callback) {
      scope = normalizeScope(scope); return serial(scopeKey(scope), async () => {
        await validateDirectory(); const target = filename(scope), lockPath = target + '.lock'; await assertNoLinks(lockPath);
        let compromised = false;
        const release = await lockfile.lock(target, { realpath: false, lockfilePath: lockPath, retries: { retries: 400, minTimeout: 5, maxTimeout: 50, factor: 1 }, onCompromised() { compromised = true; } });
        let state;
        try {
          await assertNoLinks(lockPath); const ownership = await lstat(lockPath);
          const assertOwned = async () => { const current = await lstat(lockPath); if (compromised || current.isSymbolicLink() || current.dev !== ownership.dev || current.ino !== ownership.ino) throw new RepositoryError('LOCK_LOST', '仓库写入权已经失效。'); };
          state = snapshotTransaction(await readSnapshot(scope)); const result = await callback(state.tx);
          await assertOwned(); if (state.dirty) await writeSnapshot(scope,state.snapshot(),assertOwned); return result;
        } finally { state?.close(); await release(); }
      });
    },
  };
}
