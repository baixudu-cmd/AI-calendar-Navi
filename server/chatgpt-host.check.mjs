// 验证独立模型切换、授权转交去重与失败不改变额度来源。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModelController, ensureHostId, attachModelController } from './chatgpt-host.mjs';
// 只使用内存凭据替身，不请求 ChatGPT。
async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'navi-controller-test-'));
  const records = {}, calls = { imported: 0, legacy: 0, chatgpt: 0 }; let fail = false;
  const provider = { status: async () => ({ connected: true, sharing: true, models: { fastAvailable: true, fast: false }, modelCatalog: [] }), importCredentials: async () => { calls.imported++; }, listModels: async () => [{ slug: 'test' }], configureModels: async () => {}, complete: async () => { calls.chatgpt++; if (fail) throw Error('额度不足'); return { text: '真实回复' }; } };
  const legacyModel = async () => { calls.legacy++; return '旧模型'; }; legacyModel.models = () => ({ fastName: 'existing' });
  const controller = await createModelController({ directory, secretStore: { get: async key => records[key], set: async (key, value) => { records[key] = value; } }, legacyModel, providerFactory: () => provider });
  return { controller, calls, directory, setFail: () => { fail = true; } };
}
test('服务器主机身份保持一致', async () => { const f = await fixture(); assert.equal(await ensureHostId(f.directory), await ensureHostId(f.directory)); });
test('相同转交编号只导入一次，激活后不回退其他模型', async () => {
  const { controller, calls, setFail } = await fixture();
  assert.equal(await controller.model([]), '旧模型');
  const transfer = { transferId: 'a'.repeat(36), credentials: {} };
  await controller.handle('chatgpt_import', transfer); await controller.handle('chatgpt_import', transfer);
  assert.equal(calls.imported, 1); assert.equal(await controller.model([]), '真实回复');
  setFail(); await assert.rejects(controller.model([]), /额度不足/); assert.equal(calls.legacy, 1);
  assert.equal(controller.model.models().fastAvailable, true);
});
test('目录和状态各有字段，外部不能通过业务动作读取凭据', async () => {
  const { controller } = await fixture(); const catalog = await controller.handle('chatgpt_models'); assert.equal(catalog.catalog[0].slug, 'test'); assert.equal(catalog.models.fast, false);
  const runtime = attachModelController({ request: async () => ({ ok: true, isolation: true }) }, controller);
  assert.equal((await runtime.request({ action: 'status' })).chatgpt.provider, 'existing');
  assert.equal((await runtime.request({ action: 'chatgpt_unsupported' })).ok, false);
});
