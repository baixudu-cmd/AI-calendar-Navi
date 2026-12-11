// 服务器登录编排回归：注入授权流程和内存控制器，验证页面成功必须晚于可靠导入。
import test from 'node:test';
import assert from 'node:assert/strict';
import { serverSignIn, serverConfiguredSignIn } from './chatgpt-server-login.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

// 模拟 beginSignIn 的顺序：先等待 onCredentials，之后才允许成功页面和 completion。
function authorizationFixture() {
  let options, finish, fail, ready; let pageSucceeded = false;
  const waiting = new Promise(resolve => { ready = resolve; });
  const completion = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  completion.catch(() => {});
  return {
    waiting, succeeded: () => pageSucceeded,
    start: async value => { options = value; return { callbackPort: 12345, completion, cancel() {} }; },
    onWaiting: () => ready(),
    async callback() { try { await options.onRegistration({ clientId: 'fixture-client', hostId: options.hostId, issuer: 'https://auth.openai.com' }); await options.onCredentials({ fixtureCredential: true }); pageSucceeded = true; finish({ fixtureCredential: true }); } catch (error) { fail(error); } },
  };
}

// 完整注入授权上下文，确保本测试和远程管理员模式都不会打开本地账户目录。
function loginOptions(flow, extra) {
  return { hostId: 'fixture-server-host', registration: undefined, onRegistration: async () => {}, beginSignIn: flow.start, onWaiting: flow.onWaiting, ...extra };
}

test('导入仍在等待时授权页面不能先成功', async () => {
  const flow = authorizationFixture(); let release, importing;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { importing = resolve; });
  const pending = serverSignIn({}, loginOptions(flow, { importCredentials: async () => { importing(); await gate; return { ok: true, sharing: true, profile: { id: 'fixture' }, models: {} }; } }));
  await flow.waiting; const callback = flow.callback(); await started;
  assert.equal(flow.succeeded(), false); release(); await callback;
  const result = await pending; assert.equal(result.stage, 'connected'); assert.equal(flow.succeeded(), true); assert.equal(Object.hasOwn(result, 'fixtureCredential'), false);
});

test('导入失败时整个登录失败，页面不能先显示成功', async () => {
  const flow = authorizationFixture(), pending = serverSignIn({}, loginOptions(flow, { importCredentials: async () => { throw Error('fixture import failure'); } }));
  await flow.waiting; await flow.callback(); await assert.rejects(pending, /import failure/); assert.equal(flow.succeeded(), false);
});

test('控制器返回失败结果也不能报告已连接', async () => {
  const flow = authorizationFixture(), pending = serverSignIn({}, loginOptions(flow, { importCredentials: async () => ({ ok: false, sharing: false }) }));
  await flow.waiting; await flow.callback(); await assert.rejects(pending, /可靠导入/); assert.equal(flow.succeeded(), false);
});

test('可复用常驻控制器且只导入一次，不创建第二个运行时', async () => {
  const flow = authorizationFixture(), calls = [];
  const pending = serverSignIn({}, loginOptions(flow, { controller: { handle: async (action, input) => { calls.push({ action, input }); return { ok: true, sharing: true, profile: { id: 'fixture' }, models: {} }; } } }));
  await flow.waiting; await flow.callback(); await pending;
  assert.equal(calls.length, 1); assert.equal(calls[0].action, 'chatgpt_import'); assert.match(calls[0].input.transferId, /^[a-f0-9-]{36}$/); assert.equal(calls[0].input.credentials.fixtureCredential, true);
});

test('可靠身份导入但未获得套餐权限时明确返回待授权', async () => {
  const flow = authorizationFixture(), pending = serverSignIn({}, loginOptions(flow, { importCredentials: async () => ({ ok: true, sharing: false, profile: { id: 'fixture' }, models: {} }) }));
  await flow.waiting; await flow.callback(); const result = await pending;
  assert.equal(result.stage, 'permission-required'); assert.equal(result.sharing, false);
});

// 只创建虚构的管理员配置；所有 HTTP 请求都由本地替身接收。
async function adminConfig(url = 'http://127.0.0.1:37892/admin') {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'navi-login-rpc-fixture-')), file = path.join(directory, 'admin-rpc.json');
  await fs.writeFile(file, JSON.stringify({ url, token: 'fixture-admin-token-long-enough' }), { mode: 0o600 });
  return { adminRpcConfig: file };
}

test('配置常驻管理入口后，登录上下文注册和导入全部使用同一 RPC', async () => {
  const config = await adminConfig(), flow = authorizationFixture(), calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url.pathname, '/admin'); assert.equal(init.headers.authorization, 'Bearer fixture-admin-token-long-enough');
    const body = JSON.parse(init.body); calls.push(body);
    return Response.json(body.action === 'login_context' ? { ok: true, hostId: 'fixture-remote-host' } : body.action === 'registration_save' ? { ok: true } : { ok: true, sharing: true, profile: { id: 'fixture-public' }, models: {} });
  };
  const pending = serverConfiguredSignIn(config, { beginSignIn: flow.start, onWaiting: flow.onWaiting, fetchImpl });
  await flow.waiting; await flow.callback(); const result = await pending;
  assert.deepEqual(calls.map(call => call.action), ['login_context', 'registration_save', 'credentials_import']);
  assert.equal(calls[1].input.registration.hostId, 'fixture-remote-host'); assert.equal(calls[2].input.credentials.fixtureCredential, true);
  assert.equal(result.profile.id, 'fixture-public'); assert.doesNotMatch(JSON.stringify(result), /fixture-admin-token|fixtureCredential/);
});

test('管理 RPC 不可用时直接失败，不创建本地账户目录或授权回调', async () => {
  const config = await adminConfig(); let starts = 0;
  await assert.rejects(serverConfiguredSignIn(config, { beginSignIn: async () => { starts++; }, fetchImpl: async () => { throw Error('fixture RPC unavailable'); } }), /RPC unavailable/);
  assert.equal(starts, 0); assert.equal(Object.hasOwn(config, 'directory'), false);
});

test('管理配置必须是专用回环入口，不复用业务或模型 token', async () => {
  for (const url of ['http://127.0.0.1:37892/model', 'https://example.invalid/admin']) await assert.rejects(serverConfiguredSignIn(await adminConfig(url), { fetchImpl: async () => { throw Error('不应请求'); } }), /专用管理入口|固定回环入口/);
  await assert.rejects(serverConfiguredSignIn({ adminRpcConfig: '' }), /路径无效/);
});

test('常驻服务返回无效上下文或注册失败时不回退本地保存', async () => {
  const config = await adminConfig();
  await assert.rejects(serverConfiguredSignIn(config, { fetchImpl: async () => Response.json({ ok: false }) }), /上下文不可用/);
  const flow = authorizationFixture();
  const pending = serverConfiguredSignIn(config, { beginSignIn: flow.start, onWaiting: flow.onWaiting, fetchImpl: async (url, init) => Response.json(JSON.parse(init.body).action === 'login_context' ? { ok: true, hostId: 'fixture-remote-host' } : { ok: false }) });
  await flow.waiting; await flow.callback(); await assert.rejects(pending, /注册信息未能保存/); assert.equal(flow.succeeded(), false);
});

test('未配置常驻服务的旧调用继续支持显式注入控制器', async () => {
  const flow = authorizationFixture(), pending = serverConfiguredSignIn({}, loginOptions(flow, { importCredentials: async () => ({ ok: true, sharing: true, models: {} }) }));
  await flow.waiting; await flow.callback(); assert.equal((await pending).stage, 'connected');
});
