// 加密存储回归：仅使用临时测试目录和虚构内容，检查真实路径、并发保存及旧格式恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServerSecretStore } from './secure-store.mjs';

// 每项测试独占新目录，不读取或删除用户已有文件。
const temporary = () => fs.mkdtemp(path.join(tmpdir(), 'navi-secure-store-fixture-'));

test('现有服务目录和解析后指向它的目录都在创建文件前拒绝', async () => {
  let writes = 0;
  const io = { ...fs, realpath: async () => '/opt/navi-calendar/private', mkdir: async () => { writes++; }, writeFile: async () => { writes++; } };
  await assert.rejects(createServerSecretStore('/opt/navi-calendar/desktop', { filesystem: io }), /独立/);
  await assert.rejects(createServerSecretStore('/fixture-link/new-child', { filesystem: io }), /现有 Navi/);
  assert.equal(writes, 0);
});

test('不存在的子目录也先解析已有祖先，不在原服务目录下创建目录', async () => {
  let creates = 0;
  const io = { ...fs, realpath: async value => { if (value === '/fixture-link/new-child') throw Object.assign(Error('fixture missing'), { code: 'ENOENT' }); return '/opt/navi-calendar'; }, mkdir: async () => { creates++; } };
  await assert.rejects(createServerSecretStore('/fixture-link/new-child', { filesystem: io }), /现有 Navi/);
  assert.equal(creates, 0);
});

test('允许独立目录的正常链接，并在实际目录保留既有加密格式', async () => {
  const root = await temporary(), real = path.join(root, 'actual'), alias = path.join(root, 'alias');
  await fs.mkdir(real); await fs.symlink(real, alias);
  const first = await createServerSecretStore(alias); await first.set('fixture-account', { value: 'fixture-only' });
  const restored = await createServerSecretStore(real);
  assert.deepEqual(await restored.get('fixture-account'), { value: 'fixture-only' });
  assert.equal((await fs.readFile(path.join(real, 'account-key.bin'))).length, 32);
  assert.equal((await fs.readFile(path.join(real, 'accounts.enc'))).includes(Buffer.from('fixture-only')), false);
});

test('同一目录的多个存储实例并发写不同槽不会互相覆盖', async () => {
  const directory = await temporary();
  const [a, b] = await Promise.all([createServerSecretStore(directory), createServerSecretStore(directory)]);
  await Promise.all(Array.from({ length: 24 }, (_, index) => (index % 2 ? a : b).set(`fixture-${index}`, { index })));
  for (let index = 0; index < 24; index++) assert.deepEqual(await a.get(`fixture-${index}`), { index });
});

test('一次写入失败不破坏原数据，也不阻塞之后的保存', async () => {
  const directory = await temporary(); let fail = false;
  const io = { ...fs, writeFile: async (filename, ...args) => { if (fail && filename.includes('accounts.enc.')) { fail = false; throw Error('fixture disk failure'); } return fs.writeFile(filename, ...args); } };
  const store = await createServerSecretStore(directory, { filesystem: io });
  await store.set('first', { retained: true }); fail = true;
  await assert.rejects(store.set('failed', {}), /disk failure/);
  await store.set('next', { saved: true });
  assert.deepEqual(await store.get('first'), { retained: true });
  assert.equal(await store.get('failed'), undefined);
  assert.deepEqual(await store.get('next'), { saved: true });
});

test('账户文件链接不会被读取或覆盖，链接目标保持原样', async () => {
  const directory = await temporary(), outside = path.join(directory, 'fixture-target');
  await fs.writeFile(outside, 'unchanged fixture', 'utf8');
  await fs.symlink(outside, path.join(directory, 'accounts.enc'));
  const store = await createServerSecretStore(directory);
  await assert.rejects(store.get('anything'), /符号链接/);
  await assert.rejects(store.set('anything', {}), /符号链接/);
  assert.equal(await fs.readFile(outside, 'utf8'), 'unchanged fixture');
  assert.equal((await fs.lstat(path.join(directory, 'accounts.enc'))).isSymbolicLink(), true);
});
