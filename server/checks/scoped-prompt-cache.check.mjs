// 通过正式微信日程核心核对缓存键稳定性及隔离；所有数据和模型均为替身。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNaviCore } from '../next/core/service.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';

test('同一微信会话复用缓存键，其他租户或会话使用不同的键', async () => {
  const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
  const keys = [];
  const completionFor = async scope => Object.assign(async payload => {
    keys.push(payload.prompt_cache_key);
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [
      { id: 'fixture-action', type:'function', function: { name:'select_assistant_reply', arguments:'{"kind":"acknowledge"}' } },
    ] } }] };
  }, { modelRequest: { promptCacheKey: scope.tenantId !== 'off' } });
  const calendarDirectory = {
    getDefaultTarget: async () => ({ id:'fixture-calendar', timezone:'Asia/Shanghai' }),
    bindAdapter: async () => ({ listEvents: assert.fail, createEvent: assert.fail, updateEvent: assert.fail, deleteEvent: assert.fail }),
  };
  const core = createNaviCore({ modules, calendarDirectory, repository: createMemoryRepository(), completionFor });
  const request = (tenantId, conversationId, messageId) => core.handle({
    scope: { tenantId, userId:'fixture-person' }, conversationId, messageId,
    text: '好的，谢谢', inputMode:'text',
  });
  await request('test-team', 'same', 'first');
  await request('test-team', 'same', 'second');
  await request('test-team', 'another', 'first');
  await request('another-team', 'same', 'first');
  await request('off', 'same', 'disabled');
  assert.equal(keys.length, 5);
  assert.match(keys[0], /^[a-f0-9]{64}$/u);
  assert.equal(keys[0], keys[1]);
  assert.equal(new Set(keys.slice(1, 4)).size, 3);
  assert.equal(keys[4], undefined);
});
