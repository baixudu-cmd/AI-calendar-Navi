// 运维归档将所有副本限制为本人可读，并记录摘要，恢复前逐份核对完整性。
import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { OperationError, absolute } from './contracts.mjs';

// 存储目录必须已经私有，不能跟随符号链接落到其他位置。
export async function privateDirectory(directory, { create = false } = {}) { absolute(directory); if (create) await fs.mkdir(directory, { recursive: true, mode: 0o700 }); const info = await fs.lstat(directory); if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077) throw new OperationError('PRIVATE_DIRECTORY_INVALID'); return directory; }
// 归档相对位置不接受父目录、绝对路径和控制字符。
export function archivePath(base, relative) { if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative !== path.normalize(relative) || relative.split(path.sep).some(part => ['.', '..', ''].includes(part)) || /[\x00-\x1f\x7f]/.test(relative)) throw new OperationError('INVALID_ARCHIVE_PATH'); return path.join(base, relative); }
// 摘要读取有界普通文件；原内容不会进入返回值。
export async function fileDigest(filename) { const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW); try { const info = await handle.stat(); if (!info.isFile() || info.size > 2 ** 32) throw new OperationError('ARCHIVE_FILE_INVALID'); const hash = createHash('sha256'); for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk); return { size: info.size, sha256: hash.digest('hex') }; } finally { await handle.close(); } }
// 复制时拒绝链接与设备文件，设置统一私有权限，不能复制半个目录后声称成功。
export async function copyPrivate(source, destination, { requirePrivate = false, count = { files: 0, bytes: 0 } } = {}) {
  const info = await fs.lstat(source); if (info.isSymbolicLink() || !info.isDirectory() && !info.isFile() || requirePrivate && info.mode & 0o077) throw new OperationError('SOURCE_FILE_INVALID');
  if (info.isDirectory()) { await fs.mkdir(destination, { mode: 0o700 }); for (const child of await fs.readdir(source)) await copyPrivate(path.join(source, child), path.join(destination, child), { requirePrivate, count }); }
  else { count.files++; count.bytes += info.size; if (count.files > 100000 || count.bytes > 2 ** 34) throw new OperationError('BACKUP_SIZE_LIMIT'); const input = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW); let output; try { output = await fs.open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); for await (const chunk of input.createReadStream({ autoClose: false })) await output.writeFile(chunk); } finally { await input.close(); await output?.close(); } }
}
// 清单包含所有普通文件，目录中的符号链接始终使验收失败。
export async function inventory(directory, relative = '') { const result = []; for (const name of (await fs.readdir(path.join(directory, relative))).sort()) { const child = path.join(relative, name), filename = archivePath(directory, child), info = await fs.lstat(filename); if (info.isSymbolicLink()) throw new OperationError('ARCHIVE_FILE_INVALID'); if (info.isDirectory()) result.push(...await inventory(directory, child)); else if (info.isFile()) result.push({ path: child, ...await fileDigest(filename) }); else throw new OperationError('ARCHIVE_FILE_INVALID'); } return result; }
// 文件清单与实际目录必须完全一致，不能接受漏掉或额外放入的文件。
export async function verifyArchive(directory) { await privateDirectory(directory); const value = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8')); if (value.version !== 1 || value.status !== 'complete' || !Array.isArray(value.files) || value.files.length > 100000) throw new OperationError('ARCHIVE_MANIFEST_INVALID'); const actual = (await inventory(directory)).filter(row => row.path !== 'manifest.json'); if (JSON.stringify(actual) !== JSON.stringify(value.files)) throw new OperationError('ARCHIVE_DIGEST_MISMATCH'); return value; }
