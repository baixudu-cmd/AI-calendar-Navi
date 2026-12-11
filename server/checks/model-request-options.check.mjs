// 用合成请求核对模型来源隔离、SDK 降档及 JSON 回复选项。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, Runner } from '@openai/agents';
import { createGatewayModel, gatewayPayload, textTransport } from '../next/agent/gateway-model.mjs';
import { validateConfig } from '../next/runtime/config.mjs';
import { createModelScopeRouter } from '../next/runtime/model-scopes.mjs';

test('只有显式选项会进入文字模型请求，未启用时维持原格式', async () => {
  const calls = [];
  const complete = async payload => {
    calls.push(payload);
    return { choices: [{ message: { content: '{"reply":"收到"}' } }] };
  };
  const input = { model: 'navi-fast', messages: [{ role: 'user', content: '请用 JSON 回复' }] };
  await textTransport(complete)(input);
  await textTransport(complete, { responseFormat: 'json_object', reasoningEffort: 'low' })(input);
  assert.deepEqual(calls, [
    { ...input, stream: false },
    { ...input, stream: false, response_format: { type: 'json_object' }, reasoning_effort: 'low' },
  ]);
  assert.throws(() => textTransport(complete, { responseFormat: 'json_schema' }), /格式无效/);
  assert.throws(() => textTransport(complete, { reasoningEffort: 'invalid' }), /配置无效/);
  assert.deepEqual(gatewayPayload(calls[1]), calls[0]);
});

test('SDK 在快档故障后切换到思考档对应的推理级别', async () => {
  const calls = [];
  const gateway = createGatewayModel({
    model: 'navi-fast', fallbackModel: 'navi-thinking', reasoningEffort: { fast: 'low', thinking: 'high' },
    complete: async payload => {
      calls.push(payload);
      if (calls.length === 1) throw Object.assign(Error('测试服务暂时不可用'), { code: 'MODEL_HTTP_503' });
      return { id: 'fixture-completion', choices: [{ message: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }] };
    },
  });
  const runner = new Runner({ tracingDisabled: true, traceIncludeSensitiveData: false });
  assert.equal((await runner.run(new Agent({ name: 'Navi', model: gateway.model }), '日程测试')).finalOutput, '收到');
  assert.deepEqual(calls.map(call => [call.model, call.reasoning_effort]), [['navi-fast', 'low'], ['navi-thinking', 'high']]);
  assert.equal(gateway.calls(), 2);
});

test('不同模型来源分别启用选项，换绑不会把旧选项提交给新账户', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'navi-model-request-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const grantsFile = join(directory, 'grants.json');
  const scope = { tenantId: 'fixture-team', userId: 'fixture-a' };
  const otherScope = { tenantId: 'fixture-team', userId: 'fixture-b' };
  const requestOptions = { replyJsonObject: true, reasoningEffort: { fast: 'low', thinking: 'high' }, promptCacheKey: true };
  const shape = {
    version: 1, role: 'chat-worker', http: { host: '127.0.0.1', port: 0 }, repository: { type: 'file', directory },
    secretsDirectory: directory, legacyDirectory: directory,
    model: { envFile: join(directory, 'fixture.env'), grantsFile, requestOptions, sources: [{ id: 'alternate', envFile: join(directory, 'alternate.env') }] },
  };
  const config = validateConfig(shape);
  assert.deepEqual(config.model.requestOptions, requestOptions);
  assert.equal(config.model.sources[0].requestOptions, undefined);
  for (const invalid of [{ replyJsonObject: 'true' }, { promptCacheKey: 'true' }, { reasoningEffort: true }, { reasoningEffort: { auto: 'low' } }, { reasoningEffort: { fast: 'invalid' } }]) {
    assert.throws(() => validateConfig({ ...shape, model: { ...shape.model, requestOptions: invalid } }), { code: 'INVALID_RUNTIME_CONFIG' });
  }
  // 写入隔离授权文件，模拟同一人的来源切换和另一人的单独授权。
  const assign = sourceId => writeFile(grantsFile, JSON.stringify({ version: 1, grants: [
    { ...scope, enabled: true, sourceId }, { ...otherScope, enabled: true, sourceId: 'alternate' },
  ] }), { mode: 0o600 });
  await assign(undefined);
  const calls = [];
  const completionFor = createModelScopeRouter({
    grantsFile, sourceIds: ['alternate'], complete: async payload => calls.push(['default', payload]),
    completeForSource: async sourceId => async payload => calls.push([sourceId, payload]),
    requestOptionsForSource: sourceId => sourceId === undefined ? config.model.requestOptions : config.model.sources[0].requestOptions,
  });
  const selected = await completionFor(scope);
  assert.deepEqual(selected.modelRequest, requestOptions);
  assert.equal((await completionFor(otherScope)).modelRequest, undefined);
  const advanced = { model: 'navi-fast', reasoning_effort: 'low' };
  await selected(advanced);
  await assign('alternate');
  await assert.rejects(selected(advanced), { code: 'MODEL_ACCOUNT_REQUIRED' });
  await assert.rejects(selected({ model: 'navi-fast', prompt_cache_key: 'a'.repeat(64) }), { code: 'MODEL_ACCOUNT_REQUIRED' });
  await assert.rejects((await selected.prepare()).complete(advanced), { code: 'MODEL_ACCOUNT_REQUIRED' });
  await selected({ model: 'navi-fast' });
  assert.deepEqual(calls, [['default', advanced], ['alternate', { model: 'navi-fast' }]]);
});
