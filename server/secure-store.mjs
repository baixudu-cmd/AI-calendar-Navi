// 独立服务器的加密账户存储；常驻宿主内的并发保存按实际文件路径串行处理。
import fs from 'node:fs/promises';
import path from 'node:path';
import { isProtectedDirectory } from './protected-directory.mjs';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';

const writeQueues = new Map();

// 同一实际账户文件共用队列，避免并发读改写丢失其他存储槽。
async function serialize(file, work) {
  const previous = writeQueues.get(file) || Promise.resolve();
  const current = previous.catch(() => {}).then(work);
  writeQueues.set(file, current);
  try { return await current; }
  finally { if (writeQueues.get(file) === current) writeQueues.delete(file); }
}

// 创建目录前解析已有祖先，防止符号链接把新账户文件导向原服务目录。
async function independentDirectory(directory, io) {
  if (!path.isAbsolute(directory || '') || isProtectedDirectory(path.resolve(directory))) throw new Error('必须配置独立数据目录');
  let ancestor = path.resolve(directory), suffix = [];
  for (;;) {
    try { ancestor = await io.realpath(ancestor); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor); }
  }
  if (isProtectedDirectory(path.join(ancestor, ...suffix))) throw new Error('账户存储不能使用现有 Navi 目录');
  await io.mkdir(directory, { recursive: true, mode: 0o700 });
  const real = await io.realpath(directory);
  if (isProtectedDirectory(real)) throw new Error('账户存储不能使用现有 Navi 目录');
  return real;
}

// 账户文件不跟随文件级符号链接，原有链接和目标文件都保留。
async function rejectLinkedFile(filename, io) {
  try { if ((await io.lstat(filename)).isSymbolicLink()) throw new Error('账户文件不能使用符号链接'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// 保留既有账户文件格式，不迁移或复制生产日历凭据。
export async function createServerSecretStore(directory, { filesystem: io = fs } = {}) {
  directory = await independentDirectory(directory, io);
  const keyFile = path.join(directory, 'account-key.bin');
  const file = path.join(directory, 'accounts.enc');
  const key = await serialize(file, async () => {
    await rejectLinkedFile(keyFile, io);
    try { return await io.readFile(keyFile); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const value = randomBytes(32);
      try { await io.writeFile(keyFile, value, { mode: 0o600, flag: 'wx' }); return value; }
      catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; await rejectLinkedFile(keyFile, io); return io.readFile(keyFile); }
    }
  });
  if (key.length !== 32) throw new Error('独立账户密钥格式无效');
  // 每次重新读取，避免不同账户的更新互相覆盖。
  async function read() {
    let data;
    await rejectLinkedFile(file, io);
    try { data = await io.readFile(file); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'));
  }
  return {
    get: async id => (await read())[id],
    // 先完整写入临时文件，再替换原文件，保持既有格式和权限。
    async set(id, value, { beforeCommit } = {}) {
      return serialize(file, async () => {
        const values = await read(); values[id] = value;
        const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
        const body = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
        const temporary = `${file}.${randomUUID()}.tmp`;
        await io.writeFile(temporary, Buffer.concat([nonce, cipher.getAuthTag(), body]), { mode: 0o600, flag: 'wx' });
        // 宿主在临时密文写好后再次核对续期代际，失权时不替换当前授权。
        await beforeCommit?.();
        await io.rename(temporary, file);
      });
    },
  };
}
