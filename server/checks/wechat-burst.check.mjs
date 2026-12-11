// 合成账号经微信验签和正式队列运行，不访问真实日历、模型或通知。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApplication } from '../next/api/application.mjs';
import { createNextDirectWeixinBridge } from '../next/channels/direct-bridge.mjs';
import { createWechatVerifier, signWechatEnvelope } from '../next/channels/wechat.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { DEFAULT_WECHAT_DEBOUNCE_MS } from '../next/core/wechat-burst.mjs';
import { createQueueWorker, trackIdentity } from '../next/runtime/queue.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';

const scope = { tenantId: 'isolated', userId: 'calendar-owner' };
const secret = 'test-only-wechat-channel-secret';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const asWechatId = (account, sender, id) => 'weixin:' + digest([account, sender, id]);

// 保留真实队列与回执，记录最终交给日程流程的文字及执行次数。
function fixture({ wechatDebounceMs = 2500, leaseMs = 180000, onBusiness } = {}) {
  let timestamp = Date.parse('2026-12-11T08:00:00Z');
  const clock = () => new Date(timestamp).toISOString();
  const advance = elapsed => { timestamp += elapsed; };
  const repository = createMemoryRepository(), received = [], authorizations = [];
  const verify = createWechatVerifier({ secrets: async () => secret, clock: () => timestamp });
  const identity = {
    async resolveWechat({ envelope }) {
      const { receivingAccountId, platformUserId } = await verify(envelope);
      return { scope, authorization: { kind: 'wechat', id: digest([receivingAccountId, platformUserId]) } };
    },
  };
  const modules = {
    state: { createShortTermStateStore: state => ({ snapshot: () => state }) },
    api: {
      async handleCalendarAgentRequest({ text }) {
        received.push(text);
        await onBusiness?.(text);
        return { ok: true, reply: '收到，' + text };
      },
    },
  };
  const authorize = async (_scope, auth) => { authorizations.push(auth.id); return true; };
  const core = (workerDebounceMs = wechatDebounceMs) => createNaviCore({ clock, repository, modules, wechatDebounceMs: workerDebounceMs, leaseMs, deferExecution: true, authorize,
    decisionFactory: () => ({}), calendarDirectory: { getDefaultTarget: async () => ({ timezone: 'Asia/Shanghai' }) } });
  const api = createApplication({ identity, core: core(), product: {
    controls: { handle: async (_principal, envelope) => envelope.text === '日历设置' ? { ok: true, status: 'complete', reply: '设置' } : undefined,
      result: async () => undefined },
  } });
  const request = (messageId, text, options = {}) => {
    const envelope = signWechatEnvelope({ receivingAccountId: 'acct-a', platformUserId: 'sender-a', conversationId: 'default',
      text, messageId, timestamp, ...options }, secret);
    return api.request({ action: 'wechat_message', input: { envelope } });
  };
  return { request, api, core, repository, received, authorizations, advance, now: () => timestamp };
}

test('原文和编号分别保留，重启后的工作者只执行业务一次，写在同一绑定下', async () => {
  const { request, core, received, authorizations, advance } = fixture();
  assert.equal((await request('a', '帮我放一场物料验收')).status, 'queued');
  advance(900);
  await request('b', '周五 15:20，去会议中心');
  assert.equal((await core().resumeQueued(scope))[0].status, 'queued');
  advance(1600);
  await Promise.all([core().resumeQueued(scope), core().resumeQueued(scope)]);
  assert.deepEqual(received, ['帮我放一场物料验收\n周五 15:20，去会议中心']);
  assert.deepEqual(new Set(authorizations), new Set([digest(['acct-a', 'sender-a'])]));
  assert.equal((await core().result(scope, { messageId: 'a' })).reply, '收到，' + received[0]);
  const expected = { ok: true, status: 'complete', conversationId: 'default', messageId: 'b', delivery: 'silent', reply: '' };
  assert.deepEqual(await core().result(scope, { messageId: 'b' }), expected);
  assert.deepEqual(await request('b', '周五 15:20，去会议中心'), expected);
  await assert.rejects(request('b', '周五 16:00'), /同一消息编号/);
  const history = (await core().history(scope)).messages;
  assert.deepEqual(history.map(item => item.role), ['user', 'user', 'assistant']);
  assert.deepEqual(history.slice(0, 2).map(item => item.messageId), ['a', 'b']);
});

test('不同账号、发送人、会话、附件和命令各自处理，关闭后无需等待', async () => {
  const { request, core, received, advance } = fixture();
  await request('a', '先看下周一');
  await request('b', '周二也看一下', { platformUserId: 'sender-b' });
  await request('c', '顺便看看周三', { receivingAccountId: 'acct-b', platformUserId: 'sender-b' });
  await request('d', '周四有没有空', { receivingAccountId: 'acct-b', platformUserId: 'sender-b', conversationId: 'new' });
  await request('e', '月底帮我看看', { receivingAccountId: 'acct-b', platformUserId: 'sender-b', conversationId: 'new', inputMode: 'voice_text' });
  await request('f', '查下午的空档');
  await request('control', '日历设置');
  await request('g', '列下明天的安排');
  await request('list', '查看待办');
  await request('h', '看看周五的会议');
  advance(2500);
  await core().resumeQueued(scope);
  assert.deepEqual(received, ['先看下周一', '周二也看一下', '顺便看看周三', '周四有没有空', '月底帮我看看',
    '查下午的空档', '列下明天的安排', '查看待办', '看看周五的会议']);
  const off = fixture({ wechatDebounceMs: 0 });
  await off.request('a', '看看下午');
  await off.request('b', '再看看明天');
  await off.core().resumeQueued(scope);
  assert.deepEqual(off.received, ['看看下午', '再看看明天']);
});

test('合并后的执行失去租约时，补充消息保持静默并且不会重新执行', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { request, core, received, advance } = fixture({ leaseMs: 1000,
    onBusiness: async text => { if (text.startsWith('验收')) { started.resolve(); await release.promise; } } });
  await request('a', '验收项目');
  await request('b', '明天下午两点');
  advance(2500);
  const crashed = core().resumeQueued(scope);
  await started.promise;
  assert.equal((await core().result(scope, { messageId: 'b' })).delivery, 'silent');
  advance(1000);
  assert.equal((await core().result(scope, { messageId: 'b' })).status, 'uncertain');
  await request('c', '看看下周二');
  advance(2500);
  await core().resumeQueued(scope);
  release.resolve();
  await assert.rejects(crashed, /处理权已变化/);
  assert.deepEqual(received, ['验收项目\n明天下午两点', '看看下周二']);
  const follower = await core().result(scope, { messageId: 'b' });
  assert.equal(follower.status, 'uncertain');
  assert.equal(follower.delivery, 'silent');
});

test('存在需确认的预览时保留原消息边界，普通补时间仍可合并', async () => {
  const { request, core, repository, received, advance } = fixture();
  const session = 'session_' + digest('default');
  await repository.transaction(scope, tx => tx.put('core_state', session, { state: {
    conversation_context: { pending: [{ missing: ['confirmed'] }] },
  } }));
  await request('a', '之前的方案发我看看');
  await request('b', '顺手查下周三');
  await core().resumeQueued(scope);
  assert.deepEqual(received, ['之前的方案发我看看', '顺手查下周三']);
  await repository.transaction(scope, async tx => {
    const current = await tx.get('core_state', session);
    await tx.put('core_state', session, { state: { pending_clarification: { missing: ['start_time'] } } },
      { expectedRevision: current.revision });
  });
  await request('c', '设备巡检');
  await request('d', '周一下午 14:00');
  advance(2500);
  await core().resumeQueued(scope);
  assert.equal(received.at(-1), '设备巡检\n周一下午 14:00');
});

test('正式桥接先确认入队再放行，重启时只查询静默回执，微信只发一条', async () => {
  const { api, core, now, advance } = fixture();
  const sent = [], calls = [];
  const temp = await mkdtemp(path.join(tmpdir(), 'navi-wechat-burst-'));
  const journalPath = path.join(temp, 'journal.json');
  const waitForCutoff = Promise.withResolvers();
  const leader = { accountId: 'acct-a', senderId: 'sender-a', messageId: 'a', text: '录入道具核对', send: async reply => sent.push(reply) };
  const follower = { ...leader, messageId: 'b', text: '明天 14:20' };
  const createBridge = async (file, wait) => createNextDirectWeixinBridge({
    endpoint: 'http://127.0.0.1/api', legacyDirectory: new URL('../next/legacy/', import.meta.url).pathname,
    journalPath: file, secretSource: async () => secret, now, wait,
    fetch: async (_url, request) => {
      const body = JSON.parse(request.body);
      calls.push([body.action, body.input.envelope.messageId]);
      const result = await api.request(body);
      return { ok: true, json: async () => result };
    },
  });
  const bridge = await createBridge(journalPath, () => waitForCutoff.promise);
  await bridge.accept(leader);
  await bridge.accept(follower);
  assert.deepEqual(sent, []);
  // 新进程读到未完结的补充消息记录，模拟此前只来得及落盘 processing。
  const recoveryPath = path.join(temp, 'restart.json');
  await writeFile(recoveryPath, await readFile(journalPath));
  advance(2500);
  await core().resumeQueued(scope);
  const recovered = await createBridge(recoveryPath, async () => {});
  await recovered(follower);
  waitForCutoff.resolve();
  await Promise.all([bridge(leader), bridge(follower)]);
  await recovered(follower);
  assert.deepEqual(sent, ['收到，录入道具核对\n明天 14:20']);
  const signedFollower = asWechatId('acct-a', 'sender-a', 'b');
  assert.equal(calls.filter(([action, id]) => action === 'wechat_message' && id === signedFollower).length, 1);
  assert.ok(calls.some(([action, id]) => action === 'wechat_status' && id === signedFollower));
});


test('清楚的单日查询可以马上处理，遇到待补事项则继续按原流程判断', async () => {
  const { request, core, repository, received, advance } = fixture({ wechatDebounceMs: 1400 });
  await request('a', '明天有什么安排？');
  assert.equal((await core().resumeQueued(scope))[0].status, 'complete');
  assert.deepEqual(received, ['明天有什么安排？']);

  const session = 'session_' + digest('default');
  await repository.transaction(scope, async tx => {
    const current = await tx.get('core_state', session);
    await tx.put('core_state', session, { state: { pending_clarification: { missing: ['startTime'] } } },
      { expectedRevision: current.revision });
  });
  await request('b', '后天有什么安排？');
  assert.equal((await core().resumeQueued(scope))[0].status, 'queued');
  advance(1400);
  await core().resumeQueued(scope);
  assert.deepEqual(received, ['明天有什么安排？', '后天有什么安排？']);
});

test('清楚的单日查询单独回复，仍排在早收到的事项之后', async () => {
  const { request, core, received, advance } = fixture({ wechatDebounceMs: 1400 });
  await request('a', '帮我安排一次盘点');
  advance(800);
  await request('b', '后天有什么日程？');
  assert.equal((await core().resumeQueued(scope))[0].status, 'queued');
  assert.deepEqual(received, []);
  advance(600);
  await core().resumeQueued(scope);
  assert.deepEqual(received, ['帮我安排一次盘点', '后天有什么日程？']);
  assert.equal((await core().result(scope, { messageId: 'b' })).reply, '收到，后天有什么日程？');
});

test('700 毫秒内的短句继续合并，到截止的下一条保留独立回执', async () => {
  const { request, core, received, advance } = fixture({ wechatDebounceMs: DEFAULT_WECHAT_DEBOUNCE_MS });
  await request('first', '帮我留一场灯光调试');
  advance(699);
  await request('follow', '明天 16:10');
  assert.equal((await core().resumeQueued(scope))[0].status, 'queued');
  advance(1);
  await request('next', '帮我核对空调报价');
  await core().resumeQueued(scope);
  assert.deepEqual(received, ['帮我留一场灯光调试\n明天 16:10']);
  advance(700);
  await core().resumeQueued(scope);
  assert.deepEqual(received, ['帮我留一场灯光调试\n明天 16:10', '帮我核对空调报价']);
});

test('含日期和钟点的单句长消息可以跳过短窗，无完整句界时保留等待', async () => {
  const { request, core, received, advance } = fixture({ wechatDebounceMs: DEFAULT_WECHAT_DEBOUNCE_MS });
  const sentence = '下周三16:20和设备组在北区灯光工作台一起复核主控板故障清单。';
  await request('complete', sentence);
  assert.equal((await core().resumeQueued(scope))[0].status, 'complete');
  await request('fragment', sentence.slice(0, -1));
  assert.equal((await core().resumeQueued(scope))[0].status, 'queued');
  advance(700);
  await core().resumeQueued(scope);
  assert.deepEqual(received, [sentence, sentence.slice(0, -1)]);
});

test('重启后的工作者按接收时保存的截止唤醒，早于下一次常规扫描', async t => {
  assert.equal(DEFAULT_WECHAT_DEBOUNCE_MS, 700);
  const f = fixture({ wechatDebounceMs: DEFAULT_WECHAT_DEBOUNCE_MS });
  const identity = trackIdentity({ resolveSession: async () => ({ scope }), assertStoredScope: async () => {} }, f.repository);
  await identity.resolveSession();
  await f.request('a', '记录一个验收事项');
  f.advance(300);

  const firstSweep = Promise.withResolvers(), secondSweep = Promise.withResolvers();
  const waiting = [firstSweep, secondSweep];
  t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
  const worker = createQueueWorker({
    repository: f.repository, identity, core: f.core(2500), intervalMs: 1000, now: f.now, keepAlive: true,
    onSweep: result => waiting.shift()?.resolve(result),
  });
  t.after(() => worker.stop());
  worker.start();
  t.mock.timers.tick(0);
  await worker.sweep();
  await firstSweep.promise;
  assert.deepEqual(f.received, []);
  f.advance(399);
  t.mock.timers.tick(399);
  assert.deepEqual(f.received, []);
  f.advance(1);
  t.mock.timers.tick(1);
  await secondSweep.promise;
  assert.deepEqual(f.received, ['记录一个验收事项']);
});
