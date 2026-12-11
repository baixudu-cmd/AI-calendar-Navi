// 桌面协议测试使用假依赖，不读取或写入真实日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { handleDesktopRequest, readRequest, validateRequest } from './bridge-core.mjs';

// 检查协议白名单和限定日期，不允许客户端执行命令或选择路径。
test('limits requests and calendar ranges', () => {
  for (const input of [{ action: 'exec' }, { action: 'workspace', startDate: '2026-02-31', endDate: '2026-03-01' }, { action: 'workspace', startDate: '2026-01-01', endDate: '2026-12-01' }, { action: 'chat', text: 'hello', messageId: '../file' }]) assert.throws(() => validateRequest(input));
  assert.deepEqual(validateRequest({ action: 'health', command: 'rm', path: '/etc/passwd' }), { action: 'health' });
});

// 检查只读同步不会调用聊天或写入接口。
test('workspace stays read-only and keeps server facts', async () => {
  const result = await handleDesktopRequest({ action: 'workspace', startDate: '2026-10-01', endDate: '2026-11-01' }, { workspace: async () => ({ events: [{ id: 'real' }], todos: [], reminders: [] }), chat: () => { throw Error('unexpected'); } });
  assert.equal(result.events[0].id, 'real');
  assert.equal(result.ok, true);
});

// 服务端拒绝也保留真实回执，不改写成成功。
test('chat preserves refusal and sends each message once', async () => {
  let calls = 0;
  const result = await handleDesktopRequest({ action: 'chat', text: '明天有什么安排', messageId: 'desktop_test_001' }, { chat: async () => { calls++; return { ok: false, reply: '需要确认', actionType: 'pending' }; } });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.reply, '需要确认');
});

// SSH 输入限制可以拦住损坏和过大请求。
test('bounds stdin input', async () => {
  assert.deepEqual(await readRequest(Readable.from(['{"action":"health"}'])), { action: 'health' });
  await assert.rejects(readRequest(Readable.from(['invalid'])), /JSON/);
  await assert.rejects(readRequest(Readable.from(['0123456789']), { maxBytes: 5 }), /长度/);
});

// 完成、搁置和恢复都只传固定操作与选中标识，禁止批量或任意补丁。
test('todo operations keep explicit identifiers', async () => {
  for (const operation of ['complete', 'shelve', 'restore']) {
    const result = await handleDesktopRequest({ action: 'todo', seedId: 'seed-1', operation }, { todo: async request => ({ ok: true, reply: request.operation, selected: request.seedId }) });
    assert.equal(result.selected, 'seed-1');
  }
  assert.throws(() => validateRequest({ action: 'todo', seedId: 'seed-1', operation: 'delete_all' }));
  assert.throws(() => validateRequest({ action: 'todo', seedId: '../state', operation: 'complete' }));
});
