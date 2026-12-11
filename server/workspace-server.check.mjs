// 验证独立服务器入口不会读取生产状态，并限制请求体和凭据存储。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { createServerRuntime, readBody } from './workspace-server.mjs';

test('服务器拒绝生产目录', async () => { await assert.rejects(createServerRuntime({ directory: '/opt/navi-calendar/state' }), /独立数据目录/); });
test('独立服务创建自己的状态与账户加密密钥', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'navi-server-test-'));
  const runtime = await createServerRuntime({ directory, timezone: 'Asia/Shanghai', modelTimeoutMs: 1000 });
  const status = await runtime.request({ action: 'status' });
  assert.equal(status.ok, true); assert.deepEqual(status.accounts, []); assert.equal((await fs.stat(path.join(directory, 'account-key.bin'))).mode & 0o777, 0o600);
});
test('入口只解析有限JSON', async () => {
  assert.deepEqual(await readBody(Readable.from([Buffer.from('{"action":"status"}')])), { action: 'status' });
  await assert.rejects(readBody(Readable.from([Buffer.alloc(30)]), 10), /过大/);
  await assert.rejects(readBody(Readable.from([Buffer.from('not json')])), /有效 JSON/);
});
