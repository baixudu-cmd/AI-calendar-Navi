// 使用合成微信身份、回执及日历，验证慢任务进度和最终回执分别投递。
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createApplication } from '../next/api/application.mjs';
import { createNextDirectWeixinBridge } from '../next/channels/direct-bridge.mjs';
import { createWechatVerifier } from '../next/channels/wechat.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';

const secret = 'fixture-only-wechat-progress';
const scope = { tenantId: 'isolated-progress', userId: 'example-user' };
const route = { accountId: 'fixture-wechat', senderId: 'fixture-sender', deliveryContextToken: 'fixture-context' };
const final = { ok: true, status: 'complete', reply: '测试回执' };

// 每个用例有自己的私有去重文件，发信只进内存数组。
async function bridgeFixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'navi-wechat-progress-'));
  const base = {
    endpoint: 'http://127.0.0.1/api', legacyDirectory: new URL('../next/legacy/', import.meta.url).pathname,
    journalPath: join(directory, 'journal.json'), secretSource: async () => secret,
    progressAfterMs: 8, pollIntervalMs: 2, timeoutMs: 3000,
    ...options,
  };
  const makeBridge = () => createNextDirectWeixinBridge(base);
  return { bridge: await makeBridge(), makeBridge };
}

test('快速任务只发送最终回复', async () => {
  const sent = [];
  const { bridge } = await bridgeFixture({ fetch: async () => Response.json(final) });
  await bridge({ ...route, messageId: 'fast', text: '查看日历', send: async message => sent.push(message) });
  await delay(15);
  assert.deepEqual(sent, [final.reply]);
});

test('执行中的微信任务最多一条进度，重投和历史保留真实结果', async () => {
  const repository = createMemoryRepository(), sent = [], requests = [];
  const started = Promise.withResolvers(), release = Promise.withResolvers(), progress = Promise.withResolvers();
  const modules = { state: { createShortTermStateStore: state => ({ snapshot: () => state }) }, api: {
    async handleCalendarAgentRequest() { started.resolve(); await release.promise; return final; },
  } };
  const core = createNaviCore({ modules, repository, deferExecution: true, decisionFactory: () => ({}),
    calendarDirectory: { async getDefaultTarget() { return { timezone: 'Asia/Shanghai' }; } } });
  const verify = createWechatVerifier({ secrets: async () => secret });
  const api = createApplication({ core, identity: { async resolveWechat({ envelope }) {
    await verify(envelope);
    return { scope, authorization: { kind: 'wechat', id: 'fixture-binding' } };
  } } });
  const { bridge, makeBridge } = await bridgeFixture({ fetch: async (_url, request) => {
    const body = JSON.parse(request.body);
    requests.push(body.action);
    return Response.json(await api.request(body));
  } });
  const input = { ...route, messageId: 'one-task', text: '明天十点试音',
    async send(reply) { sent.push(reply); if (reply !== final.reply) progress.resolve(); } };
  const accepted = await bridge.accept(input);
  await delay(15);
  assert.deepEqual(sent, []);
  const worker = core.resumeQueued(scope);
  await started.promise;
  const duplicate = bridge(input);
  try {
    await Promise.race([progress.promise, delay(1000).then(() => { throw Error('未发送进度'); })]);
    await delay(12);
    assert.deepEqual(sent, ['我正在处理这条，稍等一下…']);
    assert.deepEqual((await core.history(scope)).messages.map(row => row.role), ['user']);
  } finally { release.resolve(); }
  await Promise.all([worker, accepted.delivered, duplicate]);
  await (await makeBridge())(input);
  assert.deepEqual(sent, ['我正在处理这条，稍等一下…', final.reply]);
  assert.equal(requests.filter(action => action === 'wechat_message').length, 1);
  assert.deepEqual((await core.history(scope)).messages.map(row => row.text), [input.text, final.reply]);
});

test('合并跟随消息只有静默回执，不发送进度', async () => {
  const sent = [], actions = [];
  const { bridge, makeBridge } = await bridgeFixture({ fetch: async (_url, request) => {
    const { action } = JSON.parse(request.body);
    actions.push(action);
    if (action === 'wechat_message') return Response.json({ ok: true, status: 'queued' });
    if (actions.length < 6) return Response.json({ ok: true, status: 'pending' });
    return Response.json({ ok: true, status: 'pending', delivery: 'silent', reply: '' });
  } });
  const input = { ...route, messageId: 'follower', text: '补充时间', send: async message => sent.push(message) };
  await bridge(input);
  await (await makeBridge())(input);
  assert.deepEqual(sent, []);
  assert.equal(actions.filter(action => action === 'wechat_message').length, 1);
});

test('识图慢时发一次进度；网络未确认仍只交付最终预览', async () => {
  const attempted = Promise.withResolvers(), sent = [], log = [];
  const { bridge, makeBridge } = await bridgeFixture({
    resolveMedia: async () => { await attempted.promise; return { ok: true, inputMode: 'image_text', text: '图中合成日程' }; },
    fetch: async (_url, request) => Response.json(JSON.parse(request.body).action === 'wechat_status'
      ? { ok: false, status: 'not_found' } : final),
    log: row => log.push(row.outcome),
  });
  const input = { ...route, messageId: 'image', text: '[图片]', mediaType: 'image/png', mediaPath: '/fixture.png',
    async sendProgress(message) { sent.push(message); attempted.resolve(); throw Error('synthetic transport failure'); },
    async send(message) { sent.push(message); },
  };
  await bridge(input);
  await (await makeBridge())(input);
  assert.deepEqual(sent, ['正在看这张图，稍等一下…', final.reply]);
  assert.equal(log.filter(outcome => outcome === 'progress_delivery_failed').length, 1);
});

test('本地回执过期后重投图片仍只查服务端，不再次识图或提示', async () => {
  let time = 1000, finished = false, mediaCalls = 0;
  const progress = [], actions = [];
  const { bridge, makeBridge } = await bridgeFixture({
    ttlMs: 100, now: () => time,
    async resolveMedia() { mediaCalls++; return { ok: true, inputMode: 'image_text', text: '图中合成日程' }; },
    fetch: async (_url, request) => {
      const { action } = JSON.parse(request.body);
      actions.push(action);
      if (action === 'wechat_status') return Response.json(finished ? final : { ok: false, status: 'not_found' });
      finished = true;
      return Response.json(final);
    },
  });
  const input = { ...route, messageId: 'expired-image', text: '[图片]', mediaType: 'image/png', mediaPath: '/fixture.png',
    async sendProgress(value) { progress.push(value); }, async send() {} };
  await bridge(input);
  time += 101;
  await (await makeBridge())(input);
  assert.deepEqual(actions, ['wechat_status', 'wechat_message', 'wechat_status']);
  assert.equal(mediaCalls, 1);
  assert.deepEqual(progress, []);
});

test('进度投递卡住时有独立截止，最终回执仍能发送', async () => {
  const began = Promise.withResolvers(), log = [], sent = [];
  let sendSignal, attempts = 0;
  const { bridge } = await bridgeFixture({ progressDeliveryMs: 25,
    resolveMedia: async () => { await began.promise; return { ok: true, inputMode: 'image_text', text: '图中日程' }; },
    fetch: async (_url, request) => Response.json(JSON.parse(request.body).action === 'wechat_status'
      ? { ok: false, status: 'not_found' } : final),
    log: row => log.push(row.outcome),
  });
  await bridge({ ...route, messageId: 'slow-outbound', text: '[图片]', mediaType: 'image/png', mediaPath: '/fixture.png',
    async send(message) { sent.push(message); },
    sendProgress(_message, { signal }) {
      sendSignal = signal;
      attempts++;
      began.resolve();
      return Promise.withResolvers().promise;
    },
  });
  assert.equal(sendSignal.aborted, true);
  assert.equal(attempts, 1);
  assert.deepEqual(sent, [final.reply]);
  assert.equal(log.filter(outcome => outcome === 'progress_delivery_failed').length, 1);
});
