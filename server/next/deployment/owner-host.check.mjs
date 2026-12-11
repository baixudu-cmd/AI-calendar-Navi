// 使用空仓库验证公开版能装配各宿主角色，不读取真实配置或连接外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createMemoryRepository } from '../persistence/index.mjs';
import { createOwnerRuntime } from './owner-host.mjs';
import { hasStartTimeEvidence } from '../legacy/tool-contract/time-evidence.js';

const legacyDirectory = fileURLToPath(new URL('../legacy/', import.meta.url));
const fixture = join(legacyDirectory, 'unused-test-directory');

// 只提供占位路径，模拟启动时必须加载的飞书、微信通知和个人历史模块。
function isolatedConfig(role) {
  const worker = { enabled: true, workerId: 'isolated' };
  return {
    version: 1, role, legacyDirectory, http: { host: '127.0.0.1', port: 0 },
    repository: { type: 'file', directory: fixture }, secretsDirectory: fixture,
    model: { envFile: join(fixture, 'unused-model') }, reminders: worker, briefings: worker, sync: { enabled: true },
  };
}

for (const role of ['combined', 'api', 'chat-worker', 'notification-worker', 'sync-worker']) {
  test('隔离装配 ' + role, async () => {
    const host = {
      version: 1, legacy: { envFile: join(fixture, 'unused-env'), bindingsFile: join(fixture, 'unused-bindings') },
      openclaw: { home: fixture, path: join(fixture, 'unused-openclaw') }, personalDirectory: fixture,
    };
    const app = await createOwnerRuntime(isolatedConfig(role), host, { repository: createMemoryRepository(), secretStore: { get: assert.fail, set: assert.fail } });
    try {
      assert.equal(Boolean(app.chatWorker), app.roles.chat);
      assert.equal(Boolean(app.notificationWorker), app.roles.notify);
      assert.equal(Boolean(app.memoryDreamWorker), app.roles.notify);
      assert.equal(Boolean(app.reminders && app.briefings), app.roles.notify);
      assert.equal(Boolean(app.syncWorker), app.roles.sync);
      assert.equal(app.server.listening, false);
      assert.equal((await app.worker.sweep()).failed, 0);
    } finally { await app.close(); }
  });
}

test('默认口语钟点保留明确凌晨和零开头的 24 小时写法', { skip: !!process.env.NAVI_CLOCK_POLICY }, () => {
  for (let hour = 1; hour <= 5; hour++) {
    const early = '0' + hour + ':00', afternoon = (hour + 12) + ':00';
    for (const [evidence, expected, rejected] of [[hour + '点', afternoon, early], ['凌晨' + hour + '点', early, afternoon], [early, early, afternoon]]) {
      const source = '明天' + evidence + '开会';
      assert.ok(hasStartTimeEvidence({ startTime: expected, startTimeEvidence: evidence }, source));
      assert.ok(!hasStartTimeEvidence({ startTime: rejected, startTimeEvidence: evidence }, source));
    }
  }
});
