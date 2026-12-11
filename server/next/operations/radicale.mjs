// 恢复的日历材料交给固定官方Radicale离线校验，容器没有网络且只挂载新恢复副本。
import fs from 'node:fs/promises';
import path from 'node:path';
import { OperationError, absolute } from './contracts.mjs';
import { privateDirectory, inventory } from './files.mjs';
import { runCommand, checked } from './system.mjs';

export const RADICALE_IMAGE = 'ghcr.io/kozea/radicale@sha256:f68a99907f44b09dc12d81c3a1cdf221e3c55f08ceccfa17dc012991be9fb397';
// CLI参数已按Radicale3.9.0官方源码与实际镜像help核对，检查会建立缓存，必须使用副本。
export async function verifyRadicaleCopy(recoveryDirectory, { run = runCommand } = {}) {
  absolute(recoveryDirectory); await privateDirectory(recoveryDirectory);
  if (!/^navi-recovery-[A-Za-z0-9_-]{6,}$/.test(path.basename(recoveryDirectory)) || recoveryDirectory.includes(':')) throw new OperationError('PRODUCTION_RESTORE_FORBIDDEN');
  const calendar = path.join(await fs.realpath(recoveryDirectory), 'calendar'); await privateDirectory(calendar); await inventory(calendar);
  let folder;
  for (const candidate of ['collections', '']) { const target = path.join(calendar, candidate, 'collection-root'); try { const info = await fs.lstat(target); if (info.isDirectory() && !info.isSymbolicLink()) { if (folder !== undefined) throw new OperationError('RADICALE_STORAGE_LAYOUT_AMBIGUOUS'); folder = candidate; } } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  if (folder === undefined) throw new OperationError('RADICALE_STORAGE_LAYOUT_MISSING');
  const storage = '/recovery' + (folder ? '/' + folder : '');
  await checked(run, 'podman', ['run', '--rm', '--network=none', '--read-only', '--user=0:0', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=256m', '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m,mode=1777', '-v', calendar + ':/recovery:rw,Z', RADICALE_IMAGE, '--config', '/dev/null', '--logging-level', 'critical', '--storage-filesystem-folder', storage, '--storage-skip-broken-item', 'false', '--verify-storage'], { timeoutMs: 120000 });
  return { verified: true, parser: 'Radicale3.9.0', network: 'none' };
}
