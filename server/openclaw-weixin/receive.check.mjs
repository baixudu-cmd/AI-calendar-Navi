// 只使用合成微信消息验证分流和回执，不访问微信和真实日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { createReceiver, parseWechatUpdates, selectInbound } from './receive.mjs';
import { downloadWechatMedia } from './receive-media.mjs';
import { resolvePairing } from './pair.mjs';

const pairing = { accountId: 'friend123-im-bot', senderId: 'friend123@im.wechat' };
const owner = { accountId: 'owner123-im-bot', senderId: 'owner123@im.wechat' };

// 用真实类型字段构造合成入站消息。
function textMessage(overrides = {}) {
  return { from_user_id: pairing.senderId, to_user_id: 'friend123@im.bot', message_id: 17,
    context_token: 'test-context-17', message_type: 1, item_list: [{ type: 1, text_item: { text: '明天九点测试会议' } }], ...overrides };
}

// 合成状态存储可以跨测试接收器实例模拟同一份持久状态。
function syntheticPorts(messages) {
  let durable;
  const receipts = [], sessions = [], jobs = [], polls = [], writes = [];
  const ports = {
    pairing,
    async getUpdates(cursor) { polls.push(cursor); return { ret: 0, get_updates_buf: 'cursor-01', msgs: messages }; },
    async bridge(input) { jobs.push({ accountId: input.accountId, senderId: input.senderId, messageId: input.messageId, text: input.text }); await input.send('已收到'); },
    async sendReply(reply) { receipts.push(reply); },
    async readState() { return structuredClone(durable); },
    async writeState(state) { durable = structuredClone(state); writes.push(durable); },
    async writeContext(value) { sessions.push(value); },
  };
  return { ports, receipts, sessions, jobs, polls, writes, stored: () => structuredClone(durable) };
}

test('扫码回执拒绝主人的接收账号、微信发送人以及非官方源站', () => {
  const response = { connected: true, botToken: 'synthetic-only-secret-password', baseUrl: 'https://ilinkai.weixin.qq.com', accountId: 'friend123@im.bot', userId: pairing.senderId };
  assert.equal(resolvePairing(response, [owner], 0).pairing.accountId, pairing.accountId);
  assert.equal(resolvePairing(response, [owner], 0).credential.userId, pairing.senderId);
  assert.throws(() => resolvePairing({ ...response, accountId: owner.accountId }, [owner]), /OWNER_ROUTE_COLLISION/);
  assert.throws(() => resolvePairing({ ...response, userId: owner.senderId }, [owner]), /OWNER_ROUTE_COLLISION/);
  assert.throws(() => resolvePairing({ ...response, baseUrl: 'https://ilinkai.weixin.qq.com.example.net/' }, [owner]), /INVALID_WECHAT_ORIGIN/);
  assert.throws(() => resolvePairing({ ...response, connected: false }, [owner]), /PAIRING_INCOMPLETE/);
});

test('接收器忽略主人的发送人、接收方和 Bot 回执，回复只使用朋友的上下文', async () => {
  const accepted = textMessage();
  const fixture = syntheticPorts([
    textMessage({ from_user_id: owner.senderId, context_token: 'owner-context' }),
    textMessage({ to_user_id: 'owner123@im.bot', context_token: 'other-context' }),
    textMessage({ message_type: 2, context_token: 'robot-context' }), accepted, accepted,
  ]);
  const counts = [];
  await createReceiver({ ...fixture.ports, observe: value => counts.push(value) })();
  assert.deepEqual(counts, [{ observed: 5, accepted: 1, duplicate: 1, sender: 1, receiver: 1, messageType: 1 }]);
  assert.deepEqual(fixture.jobs, [{ accountId: pairing.accountId, senderId: pairing.senderId, messageId: 'id:17', text: '明天九点测试会议' }]);
  assert.deepEqual(fixture.sessions, [{ [pairing.senderId]: 'test-context-17' }]);
  assert.deepEqual(fixture.receipts.map(({ to, contextToken, text }) => [to, contextToken, text]), [[pairing.senderId, 'test-context-17', '已收到']]);
  assert.deepEqual(fixture.writes.map(row => [row.cursor, row.pending.length]), [['cursor-01', 1], ['cursor-01', 0]]);
});

test('接收器重启继续已保存的原消息，回执编号不变且不会提前读取后续微信批次', async () => {
  const fixture = syntheticPorts([textMessage()]);
  let sentOnce;
  const first = createReceiver({ ...fixture.ports, async sendReply(value) { sentOnce = value; throw Error('mock network interruption'); } });
  await assert.rejects(first(), /mock network interruption/);
  assert.equal(fixture.stored().pending.length, 1);
  await createReceiver(fixture.ports)();
  assert.deepEqual(fixture.polls, ['']);
  assert.deepEqual(fixture.receipts, [sentOnce]);
  assert.equal(fixture.stored().pending.length, 0);
});

test('朋友微信的进度与最终回执各用独立编号，沿用同一原始路由', async () => {
  const fixture = syntheticPorts([textMessage()]);
  await createReceiver({ ...fixture.ports, async bridge(input) {
    await input.sendProgress('处理中', { signal: new AbortController().signal, timeoutMs: 1000 });
    await input.send('已收到');
  } })();
  assert.deepEqual(fixture.receipts.map(({ to, contextToken, text }) => [to, contextToken, text]), [
    [pairing.senderId, 'test-context-17', '处理中'], [pairing.senderId, 'test-context-17', '已收到'],
  ]);
  assert.match(fixture.receipts[0].clientId, /^navi-progress-[a-f0-9]{40}$/);
  assert.notEqual(fixture.receipts[0].clientId, fixture.receipts[1].clientId);
  assert.deepEqual(fixture.receipts.map(row => row.timeoutMs), [1000, undefined]);
});

test('持久队列身份不符时停止，保存失败时一条消息都不执行', async () => {
  const fixture = syntheticPorts([textMessage()]);
  await assert.rejects(createReceiver({ ...fixture.ports, readState: async () => ({ ...owner, version: 1, cursor: '', pending: [] }) })(), /STATE_ROUTE_MISMATCH/);
  assert.deepEqual(fixture.polls, []);
  await assert.rejects(createReceiver({ ...fixture.ports, writeState: async () => { throw Error('synthetic storage failure'); } })(), /synthetic storage failure/);
  assert.deepEqual(fixture.jobs, []);
  assert.deepEqual(fixture.sessions, []);
});

test('缺少上下文、稳定消息编号或文本时不处理；缺少接收字段时由专属凭据保证路由', () => {
  assert.equal(selectInbound(textMessage({ context_token: '' }), pairing), null);
  assert.equal(selectInbound(textMessage({ message_id: undefined }), pairing), null);
  assert.equal(selectInbound(textMessage({ item_list: [] }), pairing), null);
  assert.equal(selectInbound(textMessage({ to_user_id: undefined }), pairing).id, 'id:17');
});

test('iLink 的相邻 64 位十进制编号不会被 JavaScript 舍入并吞掉任一条消息', async () => {
  const seed = JSON.stringify(textMessage({ message_id: 'MESSAGE_PLACEHOLDER' }));
  const first = '72057594037927936', second = '72057594037927937';
  const input = '{"ret":0,"get_updates_buf":"cursor-64","msgs":[' + seed.replace('"MESSAGE_PLACEHOLDER"', first) + ',' + seed.replace('"MESSAGE_PLACEHOLDER"', second) + ']}';
  assert.equal(JSON.parse(input).msgs[0].message_id, JSON.parse(input).msgs[1].message_id);
  const canonical = parseWechatUpdates(input);
  assert.deepEqual(canonical.msgs.map(row => row.message_id), [first, second]);
  const fixture = syntheticPorts(canonical.msgs);
  await createReceiver(fixture.ports)();
  assert.deepEqual(fixture.jobs.map(row => row.messageId), ['id:' + first, 'id:' + second]);
  assert.notEqual(fixture.receipts[0].clientId, fixture.receipts[1].clientId);
});

test('独立通道在第一条等待回复时继续拉取，持久保留未完成消息与语音来源', async () => {
  const fixture = syntheticPorts([]);
  const jobs = [], deliveries = [];
  const voice = textMessage({ message_id: 19, item_list: [{ type: 3, voice_item: { text: '下午四点' } }] });
  const batches = [[textMessage()], [textMessage({ message_id: 18 }), voice], []];
  const bridge = Object.assign(fixture.ports.bridge, {
    async accept(input) {
      jobs.push([input.messageId, input.inputMode]);
      const { promise, resolve } = Promise.withResolvers();
      deliveries.push(resolve);
      assert.ok(fixture.stored().pending.some(row => row.id === input.messageId));
      return { delivered: promise };
    },
  });
  const tick = createReceiver({ ...fixture.ports, bridge, async getUpdates(cursor) {
    fixture.polls.push(cursor);
    const msgs = batches.shift();
    return { ret: 0, get_updates_buf: 'next-' + batches.length, msgs };
  } });
  await tick();
  assert.deepEqual(jobs, [['id:17', undefined]]);
  await tick();
  assert.deepEqual(fixture.polls, ['', 'next-2']);
  assert.deepEqual(jobs, [['id:17', undefined], ['id:18', undefined], ['id:19', 'voice_text']]);
  assert.equal(fixture.stored().pending.length, 3);
  deliveries[1]();
  deliveries[2]();
  deliveries[0]();
  await tick();
  assert.deepEqual(fixture.stored().pending, []);
  assert.equal(jobs.length, 3);
});

test('朋友的空转写语音保留原媒体入口，别的账号和非官方 URL 都不能下载', async () => {
  const rawKey = Buffer.alloc(16, 6), key = Buffer.from(rawKey.toString('hex')).toString('base64');
  const raw = Buffer.from('synthetic-audio');
  const cipher = createCipheriv('aes-128-ecb', rawKey, null), encrypted = Buffer.concat([cipher.update(raw), cipher.final()]);
  const url = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=fixture';
  const voice = textMessage({ message_id: 21, item_list: [{ type: 3, voice_item: { text: '', playtime: 500, media: { full_url: url, aes_key: key } } }] });
  const invalid = textMessage({ message_id: 22, item_list: [{ type: 3, voice_item: { media: { full_url: 'https://example.invalid/c2c/download', aes_key: key } } }] });
  const f = syntheticPorts([voice, invalid, { ...voice, from_user_id: owner.senderId }]);
  const calls = [], forwarded = [];
  const receiver = createReceiver({ ...f.ports, async bridge(input) {
    forwarded.push([input.messageId, input.mediaType, input.durationMs, input.text, Boolean(input.loadMedia)]);
    if (input.loadMedia) assert.deepEqual(await input.loadMedia({ maxBytes: 64 }), raw);
    await input.send('已收到');
  }, loadMedia: (source, options) => downloadWechatMedia(source, { ...options, fetchImpl: async (target, request) => {
    assert.equal(request.redirect, 'error'); calls.push(target.href); return new Response(encrypted);
  } }) });
  await receiver();
  assert.deepEqual(calls, [url]);
  assert.deepEqual(forwarded, [
    ['id:21', 'audio/wechat', 500, '[语音]', true], ['id:22', 'audio/wechat', undefined, '[语音]', false],
  ]);
  assert.equal(f.stored().pending.length, 0);
  await assert.rejects(downloadWechatMedia({ url, key }, { maxBytes: 2, fetchImpl: async () => new Response(encrypted) }), /TOO_LARGE/);
});
