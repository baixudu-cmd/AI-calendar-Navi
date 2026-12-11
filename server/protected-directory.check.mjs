// 验证工作区和凭据存储共用目录保护，不读写真实数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { isProtectedDirectory } from './protected-directory.mjs';
import { createServerSecretStore } from './secure-store.mjs';
import { openState } from './workspace-v2/state.mjs';

// 即使部署方提供新路径，原安装位置仍受保护，名字相似的另一个目录不受影响。
test('工作区和加密存储都拒绝受保护路径及其子目录', async t => {
  const key = 'NAVI_PROTECTED_DATA_DIRECTORY';
  const before = process.env[key];
  t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  process.env[key] = '/fixture/owner/';
  for (const dir of ['/opt/navi-calendar', '/fixture/owner', '/fixture/owner/child']) {
    assert.equal(isProtectedDirectory(dir), true);
    await assert.rejects(openState(dir, 'Asia/Shanghai'), /独立/);
    await assert.rejects(createServerSecretStore(dir), /独立/);
  }
  assert.equal(isProtectedDirectory('/fixture/owner-copy'), false);
  process.env[key] = 'a-relative-path';
  assert.throws(() => isProtectedDirectory('/fixture/owner'), /绝对路径/);
});
