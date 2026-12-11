// 管理动作回归：使用内存账户和临时主机身份，不启动 HTTP，也不调用真实登录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createAdminHandler } from './admin-runtime.mjs';

// 每项测试保存独立的虚构账户，不读取或删除用户数据。
async function fixture() {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'navi-admin-fixture-')), values = new Map(), writes = [], calls = [];
  const handler = createAdminHandler({ directory, secretStore: { get: async key => structuredClone(values.get(key)), set: async (key, value) => { writes.push(key); values.set(key, structuredClone(value)); } }, controller: { handle: async (action, input) => { calls.push({ action, input }); return { ok: true, sharing: true, profile: { id: 'fixture' } }; } } });
  return { handler, directory, values, writes, calls };
}

test('管理上下文提供常驻主机身份和注册信息，不调用业务模型', async () => {
  const f = await fixture(); f.values.set('chatgpt-registration', { clientId: 'fixture-client' });
  const a = await f.handler({ action: 'login_context' }), b = await f.handler({ action: 'login_context' });
  assert.equal(a.ok, true); assert.match(a.hostId, /^urn:uuid:/); assert.equal(a.hostId, b.hostId);
  assert.deepEqual(a.registration, { clientId: 'fixture-client' }); assert.deepEqual(f.calls, []); assert.deepEqual(f.writes, []);
});

test('注册保存只写专用槽，返回结果不带注册或凭据', async () => {
  const f = await fixture(), { hostId } = await f.handler({ action: 'login_context' });
  const registration = { clientId: 'fixture-client', hostId, issuer: 'https://auth.openai.com', profile: { id: 'fixture', name: '测试用户' } };
  assert.deepEqual(await f.handler({ action: 'registration_save', input: { registration } }), { ok: true });
  assert.deepEqual(f.values.get('chatgpt-registration'), registration); assert.deepEqual(f.writes, ['chatgpt-registration']); assert.deepEqual(f.calls, []);
});

test('注册保存拒绝无效客户端、主机、发行方及额外凭据字段', async () => {
  const f = await fixture(), { hostId } = await f.handler({ action: 'login_context' });
  const baseline = { clientId: 'fixture-client', hostId, issuer: 'https://auth.openai.com' };
  for (const registration of [{ ...baseline, clientId: 'dynamic_agent_client' }, { ...baseline, hostId: 'different-host' }, { ...baseline, issuer: 'https://different.invalid' }, { ...baseline, accessToken: 'fixture-only' }, { ...baseline, profile: [] }]) await assert.rejects(f.handler({ action: 'registration_save', input: { registration } }));
  assert.deepEqual(f.writes, []); assert.deepEqual(f.calls, []);
});

test('凭据导入只交给已有控制器，并保留转交编号', async () => {
  const f = await fixture(), input = { transferId: 'fixture-transfer', credentials: { fixture: true } };
  const result = await f.handler({ action: 'credentials_import', input });
  assert.equal(result.ok, true); assert.deepEqual(f.calls, [{ action: 'chatgpt_import', input }]); assert.deepEqual(f.writes, []);
});

test('管理接口不能变成模型调用或通用业务入口', async () => {
  const f = await fixture();
  for (const action of ['chatgpt_complete', 'workspace_v2', 'chat', 'unknown']) await assert.rejects(f.handler({ action }), /不支持/);
  for (const request of [null, [], { action: 'login_context', input: [] }]) await assert.rejects(f.handler(request), /请求无效/);
  assert.deepEqual(f.calls, []); assert.deepEqual(f.writes, []);
});
