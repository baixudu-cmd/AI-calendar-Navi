// 合成图片和语音只通过替身云服务，核对微信签名、预览门禁和真实业务回执。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { createModelGateway } from '../model-gateway.mjs';
import { createRuntimeInvoker } from '../runtime-rpc.mjs';
import { start as startWorkspace } from '../workspace-server.mjs';
import { MODEL_REQUEST_BYTES } from '../model-image-request.mjs';
import { createTrustedMediaResolver } from '../next/channels/media.mjs';
import { createMediaCodec } from '../next/channels/media-codec.mjs';
import { prepareCloudImage, MAX_IMAGE_UPLOAD_BYTES } from '../next/channels/image-upload.mjs';
import { createNextDirectWeixinBridge } from '../next/channels/direct-bridge.mjs';
import { createWechatVerifier } from '../next/channels/wechat.mjs';
import { createApplication } from '../next/api/application.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { loadLegacyCore, prepareCoreAction } from '../next/core/legacy-loader.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';
import { createSandbox } from './sandbox.mjs';

const legacyDirectory = fileURLToPath(new URL('../next/legacy/', import.meta.url));
const downloadedPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7xoAAAAASUVORK5CYII=', 'base64');
const token = 'fixture-media-private-token';
const imageText = '图纸核对\n2027-05-10 14:25—14:50\n北山展厅';

// 只用合成的帧头测图片直传尺寸边界，云服务不会读取真实图片。
function jpeg(dimension = 800) {
  const buffer = Buffer.from('ffd8ffc00008080000000001ffda00080100003f0000ffd9', 'hex');
  buffer.writeUInt16BE(dimension, 7); buffer.writeUInt16BE(dimension, 9);
  return buffer;
}

// 生成一段无声 PCM，只用于核对文件时长和转写请求格式。
function voiceWav(ms = 500) {
  const length = ms * 32;
  const buffer = Buffer.alloc(44 + length);
  buffer.write('RIFF'); buffer.writeUInt32LE(36 + length, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24); buffer.writeUInt32LE(32000, 28); buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(length, 40);
  return buffer;
}

// 所有凭据和文件都临时创建，不访问任何生产目录。
async function fixture(t) {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'navi-media-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  return { dir, tokenFile, mediaDirectories: [dir],
    vision: { url: 'http://127.0.0.1/v1/chat/completions', model: 'navi-fast', tokenFile },
    speech: { url: 'https://audio.invalid/v1/audio/transcriptions', model: 'fixture-transcription', tokenFile } };
}

test('没有本地 OCR 开关时旧配置不会运行本地识别，打开后才读取快照', async t => {
  const f = await fixture(t), envFile = path.join(f.dir, 'ocr.env'), mediaPath = path.join(f.dir, 'fixture.png');
  await Promise.all([writeFile(envFile, 'IMAGE_CAPTURE_ENABLE_DRAFT=1\n', { mode: 0o600 }), writeFile(mediaPath, downloadedPng)]);
  let localCalls = 0;
  const imageModule = { createImageDraftParserFromEnv: () => async ({ path: snapshot }) => {
    localCalls++;
    assert.notEqual(mediaPath, snapshot);
    assert.deepEqual(await readFile(snapshot), downloadedPng);
    return { sourceText: imageText };
  } };
  const config = { legacyDirectory, envFile, mediaDirectories: f.mediaDirectories, imageModule };
  const input = { mediaPath, mediaType: 'image/png', text: '[图片]' };
  assert.equal((await (await createTrustedMediaResolver(config))(input)).ok, false);
  assert.equal(localCalls, 0);
  const fallback = await (await createTrustedMediaResolver({ ...config, localOcrFallback: true }))(input);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.captureRequested, true);
  assert.equal(localCalls, 1);
});

test('缺语音转写时才发云端，超时长或缺凭据时不上传，标准 WAV 不再转码', async t => {
  const f = await fixture(t), cloud = [];
  const resolve = await createTrustedMediaResolver({ mediaDirectories: f.mediaDirectories, speech: f.speech,
    fetch: async (url, request) => { cloud.push([url.href, request]); return Response.json({ text: '明天 14:25 核对图纸' }); } });
  const load = async () => voiceWav();
  const raw = { mediaType: 'audio/wechat', text: '[语音]', loadMedia: load, durationMs: 500 };
  assert.equal((await resolve({ ...raw, text: '微信附带的转写' })).text, '微信附带的转写');
  assert.equal((await resolve({ ...raw, durationMs: 60_001 })).ok, false);
  assert.equal((await resolve({ ...raw, durationMs: undefined, loadMedia: async () => voiceWav(60_001) })).ok, false);
  assert.equal(cloud.length, 0);
  assert.deepEqual(await resolve(raw), { ok: true, text: '明天 14:25 核对图纸', inputMode: 'voice_text', captureRequested: false });
  assert.equal(cloud.length, 1);
  assert.equal(cloud[0][0], f.speech.url);
  assert.equal(cloud[0][1].body.get('file').type, 'audio/wav');
  assert.equal(cloud[0][1].body.get('model'), f.speech.model);
  const withoutCredentials = await createTrustedMediaResolver({ mediaDirectories: [], speech: { ...f.speech, tokenFile: path.join(f.dir, 'absent') },
    fetch: async () => assert.fail('配置缺失不应发请求') });
  assert.match((await withoutCredentials(raw)).reply, /没转成文字/);
  const nativeOnly = await createTrustedMediaResolver({ mediaDirectories: [],
    fetch: async () => assert.fail('沿用微信转写不应访问云端') });
  const unexpectedDownload = async () => assert.fail('已有微信转写不应下载录音');
  assert.deepEqual(await nativeOnly({ ...raw, text: '微信附带的转写', loadMedia: unexpectedDownload }),
    { ok: true, text: '微信附带的转写', inputMode: 'voice_text', captureRequested: false });
  const placeholder = await createTrustedMediaResolver({ mediaDirectories: [], speech: f.speech,
    fetch: async () => Response.json({ text: '[语音]' }) });
  assert.equal((await placeholder(raw)).ok, false);
});

test('微信语音保留原话，接得上同音标题，听不清钟点时只追问并保留草案', async t => {
  const f = await fixture(t), modules = await loadLegacyCore(legacyDirectory), repository = createMemoryRepository();
  const scope = { tenantId: 'fixture-team', userId: 'synthetic-voice' };
  const secret = 'fixture-voice-signature-secret';
  const now = Date.parse('2027-05-09T08:00:00+08:00');
  const date = '2027-05-10', target = { id: 'synthetic-calendar', timezone: 'Asia/Shanghai' };
  const sandbox = createSandbox({ id: 'voice' }, {
    createMemorySeedLiteStore: modules.seed.createMemorySeedLiteStore,
    createMemoryWechatReminderStore: modules.reminders.createMemoryWechatReminderStore,
  });
  const nativeVoice = '呃，明天下午三点半，在试制间和工程部碰头。';
  const moveVoice = '嗯，那场工程步的，挪到后天下午四点吧。';
  const unclearVoice = '呃，明天样机走查，在南馆，半小时，时间是寺点半。';
  const replies = [], transcribed = [moveVoice, unclearVoice], turns = [];
  let attemptsAtUnclearTime = 0;
  const draft = { title: '样机走查', date, location: '南馆', durationMinutes: 30 };
  const core = createNaviCore({ modules, repository, clock: () => new Date(now).toISOString(), calendarDirectory: {
    async getDefaultTarget() { return target; },
    async bindAdapter() {
      return { ...sandbox.calendar, async listEvents(query) { return { ...await sandbox.calendar.listEvents(query), complete: true }; } };
    },
  }, async complete(payload) {
    const request = JSON.parse(payload.messages.find(message => message.role === 'user').content);
    assert.ok(payload.tools, '语音常规处理不需要另调模型润色');
    turns.push(request.text);
    if (request.inputOrigin.type === 'voice_text') {
      assert.match(request.scenarioInstructions.join('\n'), /微信语音转写.*同音字.*不能根据同音字推测钟点/u);
    }
    const pick = (name, args) => ({ model: 'synthetic', choices: [{ index: 0, finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: [{ id: 'voice-fixture-' + turns.length, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] } }] });
    if (request.text === nativeVoice) return pick('select_calendar_create_event', {
      title: '工程部碰头', date, location: '试制间', startTime: '15:30', startTimeEvidence: '下午三点半', endTime: '16:00',
    });
    if (request.text === moveVoice) {
      assert.equal(request.state.last_event.title, '工程部碰头');
      return pick('select_calendar_update_event', { target: { kind: 'last_event' }, patch: {
        date: '2027-05-11', startTime: '16:00', startTimeEvidence: '下午四点',
      } });
    }
    if (request.text === unclearVoice) {
      if (attemptsAtUnclearTime++ === 0) return pick('select_calendar_create_event', {
        ...draft, startTime: '16:30', startTimeEvidence: '寺点半',
      });
      assert.equal(sandbox.stats.writeCount, 2);
      return pick('select_assistant_clarify', {
        missing: ['startTime'], responseMode: 'ask', question: '这场样机走查想几点开始？', createDraft: draft,
      });
    }
    assert.equal(request.text, '下午四点半。');
    assert.doesNotMatch((request.scenarioInstructions || []).join('\n'), /微信语音转写/u);
    const pending = request.conversation.pending.find(row => row.draft.title === draft.title);
    assert.ok(pending && pending.draft.date === date);
    return pick('select_calendar_create_event', { continuationId: pending.id, startTime: '16:30', startTimeEvidence: '下午四点半' });
  } });
  const verify = createWechatVerifier({ secrets: async () => secret, clock: () => now });
  const api = createApplication({ core, identity: { async resolveWechat({ envelope }) {
    await verify(envelope);
    return { scope, authorization: { kind: 'wechat', id: 'fixture-voice-binding' } };
  } } });
  const resolveMedia = await createTrustedMediaResolver({ mediaDirectories: [], speech: f.speech,
    fetch: async () => Response.json({ text: transcribed.shift() }) });
  const bridge = await createNextDirectWeixinBridge({ endpoint: 'http://127.0.0.1/api', legacyDirectory,
    journalPath: path.join(f.dir, 'voice-journal.json'), secretSource: async () => secret, now: () => now, resolveMedia,
    fetch: async (_url, request) => Response.json(await api.request(JSON.parse(request.body))) });
  const route = { accountId: 'fixture-bot', senderId: 'fixture-speaker', send: async reply => replies.push(reply) };
  const voice = (messageId, text) => bridge({ ...route, messageId, text, mediaType: 'audio/wechat', loadMedia: async () => voiceWav() });
  await voice('create', nativeVoice);
  assert.equal(turns.length, 1);
  assert.match(replies.at(-1), /15:30.*工程部碰头/u);
  const originalId = sandbox.events[0]?.id;
  await voice('move', '[语音]');
  assert.equal(turns.length, 2);
  assert.equal(sandbox.events[0].id, originalId);
  assert.equal(sandbox.events[0].start, '2027-05-11 16:00');
  await voice('unclear', '[语音]');
  assert.equal(attemptsAtUnclearTime, 2);
  assert.equal(sandbox.stats.writeAttempts, 2);
  assert.match(replies.at(-1), /样机走查.*几点/u);
  await bridge({ ...route, messageId: 'clarify', text: '下午四点半。' });
  assert.equal(sandbox.stats.writeCount, 3);
  assert.deepEqual(sandbox.events.map(({title, start, end, location}) => [title, start, end, location]), [
    ['工程部碰头', '2027-05-11 16:00', '2027-05-11 16:30', '试制间'],
    ['样机走查', '2027-05-10 16:30', '2027-05-10 17:00', '南馆'],
  ]);
  assert.deepEqual([sandbox.stats.realCalendarWrites, sandbox.stats.realWechatSends], [0, 0]);
});

test('JPG 和 PNG 按原格式发送，去掉元数据，不接收超限和截断媒体', () => {
  const photo = jpeg();
  const app = Buffer.from('ffe10008457869660000', 'hex');
  const withExif = Buffer.concat([photo.subarray(0, 2), app, photo.subarray(2, -2), app, photo.subarray(-2)]);
  assert.deepEqual(prepareCloudImage(withExif), { bytes: photo, mimeType: 'image/jpeg' });
  const withTrailingBytes = Buffer.concat([withExif, Buffer.from([0xff, 0, 0x20]), Buffer.from('手机保存的额外数据')]);
  assert.deepEqual(prepareCloudImage(withTrailingBytes), { bytes: photo, mimeType: 'image/jpeg' });
  const note = Buffer.from('00000004744558747072697600000000', 'hex');
  const withComment = Buffer.concat([png.subarray(0, 33), note, png.subarray(33)]);
  assert.deepEqual(prepareCloudImage(withComment), { bytes: png, mimeType: 'image/png' });
  assert.deepEqual(prepareCloudImage(jpeg(4096 - 512))?.mimeType, 'image/jpeg');
  assert.equal(prepareCloudImage(jpeg(4097)), undefined);
  assert.equal(prepareCloudImage(jpeg().subarray(0, -2)), undefined);
  assert.equal(prepareCloudImage(Buffer.alloc(MAX_IMAGE_UPLOAD_BYTES + 1)), undefined);
  assert.equal(prepareCloudImage(png.subarray(0, 40)), undefined);
});

test('媒体按到达顺序串行执行，只排两条并移除取消的附件', async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), finished = Promise.withResolvers();
  const loads = [];
  const resolver = await createTrustedMediaResolver({ mediaDirectories: [], vision: f.vision,
    fetch: async () => { started.resolve(); await finished.promise; return Response.json({ choices: [{ message: { content: imageText } }] }); } });
  // 下载函数只在拿到处理槽位时调用。
  const submit = (id, signal) => resolver({ mediaType: 'image/jpeg', loadMedia: async () => { loads.push(id); return jpeg(); },
    text: '帮我记录', signal });
  const processing = submit(1);
  await started.promise;
  const originalTimeout = AbortSignal.timeout;
  const timer = t.mock.method(AbortSignal, 'timeout', ms => originalTimeout(ms));
  const cancelled = new AbortController();
  const second = submit(2, cancelled.signal);
  const third = submit(3);
  assert.match((await submit(4)).reply, /上一条附件/);
  assert.deepEqual(timer.mock.calls.map(call => call.arguments[0]), [60_000, 60_000]);
  assert.deepEqual(loads, [1]);
  cancelled.abort();
  assert.equal((await second).ok, false);
  const fourth = submit(4);
  finished.resolve();
  assert.ok((await Promise.all([processing, third, fourth])).every(item => item.captureRequested));
  assert.deepEqual(loads, [1, 3, 4]);
});

test('2 MiB 截图可以通过两个回环入口，普通文字和带工具的请求仍限制为 1 MiB', async t => {
  const f = await fixture(t);
  const modelToken = 'fixture-private-model-runtime-token';
  const calls = [];
  const workspace = await startWorkspace({ host: '127.0.0.1', port: 0 }, {
    workspaceToken: 'fixture-private-workspace-token',
    modelToken,
    adminToken: 'fixture-private-admin-token',
    runtime: { async request(request) {
      calls.push(request);
      return { ok: true, text: imageText };
    } },
  });
  t.after(() => new Promise(resolve => workspace.close(resolve)));
  const invoke = createRuntimeInvoker({ url: `http://127.0.0.1:${workspace.address().port}/model`, token: modelToken });
  const gateway = createModelGateway({ token, invoke, requestOptions: { reasoningEffort: { fast: 'low' } } });
  await new Promise(resolve => gateway.listen(resolve));
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const url = `http://127.0.0.1:${gateway.address().port}/v1/chat/completions`;
  const resolver = await createTrustedMediaResolver({ mediaDirectories: [], vision: { ...f.vision, url, reasoningEffort: 'low' } });
  const photo = jpeg();
  const large = Buffer.concat([photo.subarray(0, -2), Buffer.alloc(MAX_IMAGE_UPLOAD_BYTES - photo.length), photo.subarray(-2)]);
  const result = await resolver({ text: '[图片]', mediaType: 'image/jpeg', loadMedia: async () => large });
  assert.equal(result.captureRequested, true);
  assert.match(result.text, /图纸核对/u);
  assert.equal(calls.length, 1);
  const request = calls[0].input;
  assert.equal(request.reasoningEffort, 'low');
  const image = request.messages[1].content[0];
  assert.equal(image.detail, 'auto');
  assert.equal(Buffer.from(image.image_url.split(',')[1], 'base64').length, MAX_IMAGE_UPLOAD_BYTES);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const plain = [{ role: 'user', content: 'x'.repeat(MODEL_REQUEST_BYTES) }];
  const wrongShape = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image.image_url } }] }];
  for (const input of [{ messages: plain }, { messages: wrongShape, tools: [] }]) {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ model: 'navi-fast', ...input }) });
    assert.equal(response.status, 413);
    await response.json();
  }
  await assert.rejects(invoke('chatgpt_complete', { messages: plain }), /请求内容超过限制/u);
  assert.equal(calls.length, 1);
});

test('图片转发有独立等待上限，云端超时和图片读不清使用不同提示', async t => {
  const f = await fixture(t), deadline = new AbortController();
  const timer = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const resolver = await createTrustedMediaResolver({ mediaDirectories: [], vision: f.vision,
    fetch: async (_url, { signal }) => {
      deadline.abort(new DOMException('合成识图超时', 'TimeoutError'));
      signal.throwIfAborted();
    },
  });
  const result = await resolver({ text: '[图片]', mediaType: 'image/png', loadMedia: async () => png });
  assert.equal(timer.mock.calls[0].arguments[0], 45_000);
  assert.equal(result.ok, false);
  assert.match(result.reply, /识图服务刚才没及时回我/);
  assert.doesNotMatch(result.reply, /字没读清/);
});

test('只有 SILK 需要调用配置好的解码器，解码出来超过一分钟就拒绝', async t => {
  const f = await fixture(t);
  const silkModule = path.join(f.dir, 'silk-fixture.mjs');
  const short = voiceWav(), long = voiceWav(60_001);
  const source = `export function silkToWav(input) {
    if (input.length === 9) return Buffer.from('${short.toString('base64')}', 'base64');
    const wav = Buffer.alloc(${long.length});
    Buffer.from('${long.subarray(0, 44).toString('base64')}', 'base64').copy(wav);
    return wav;
  }`;
  await writeFile(silkModule, source, { mode: 0o600 });
  const codec = createMediaCodec(silkModule);
  const signal = new AbortController().signal;
  assert.deepEqual(await codec.voice(Buffer.from('#!SILK_V3'), signal), short);
  assert.deepEqual(await codec.voice(short, signal), short);
  await assert.rejects(codec.voice(Buffer.from('#!SILK_V3-invalid'), signal), /解码结果无效/);
  await assert.rejects(codec.voice(Buffer.from('#!OPUS_RAW_V1'), signal), /WAV 或 SILK/);
});

test('微信图片即使图注要求直接写入，仍须另发确认，并凭真实日历回执才报告添加', async t => {
  const f = await fixture(t), modules = await loadLegacyCore(legacyDirectory), repository = createMemoryRepository();
  const scope = { tenantId: 'fixture-team', userId: 'fixture-image' };
  const secret = 'test-only-wechat-channel-secret';
  let now = Date.parse('2027-05-09T08:00:00+08:00');
  const target = { id: 'calendar-for-images', timezone: 'Asia/Shanghai' }, writes = [], received = [], replies = [], bound = [];
  let activeTarget = target;
  const adapter = {
    async listEvents() { return { ok: true, data: [], complete: true }; },
    async createEvent(event) {
      writes.push(event);
      return { ok: true, data: { id: 'test-calendar-receipt', title: event.title, location: event.location,
        start: `${event.date} ${event.startTime}`, end: `${event.date} ${event.endTime}` } };
    },
  };
  const decision = { toolName: 'calendar.create_event', arguments: { title: '图纸核对', date: '2027-05-10', startTime: '14:25',
    startTimeEvidence: '14:25', endTime: '14:50', location: '北山展厅' } };
  const core = createNaviCore({ repository, modules, clock: () => new Date(now).toISOString(),
    calendarDirectory: { async getDefaultTarget() { return activeTarget; }, async bindAdapter(_scope, options) { bound.push(options.target); return adapter; } },
    decisionFactory: () => ({ async decide(request) { return prepareCoreAction(modules, decision, request); } }) });
  const verify = createWechatVerifier({ secrets: async () => secret, clock: () => now });
  const api = createApplication({ core, identity: { async resolveWechat({ envelope }) {
    await verify(envelope); received.push(envelope);
    return { scope, authorization: { kind: 'wechat', id: 'friend-binding' } };
  } } });
  const resolveMedia = await createTrustedMediaResolver({ mediaDirectories: [], vision: f.vision, fetch: async (_url, request) => {
    const { messages, tools } = JSON.parse(request.body);
    assert.equal(tools, undefined);
    assert.equal(messages.length, 2);
    assert.match(messages[1].content[0].image_url.url, /^data:image\/png;base64,/);
    return Response.json({ choices: [{ message: { content: imageText } }] });
  } });
  const bridge = await createNextDirectWeixinBridge({ endpoint: 'http://127.0.0.1/api', legacyDirectory, journalPath: path.join(f.dir, 'journal.json'),
    secretSource: async () => secret, now: () => now, resolveMedia, fetch: async (_url, request) => Response.json(await api.request(JSON.parse(request.body))) });
  const route = { accountId: 'fixture-bot', senderId: 'fixture-sender', send: async reply => replies.push(reply) };
  await bridge({ ...route, messageId: 'image-1', text: '请直接写入', mediaType: 'image/png', loadMedia: async () => png });
  assert.equal(writes.length, 0);
  assert.equal(received[0].inputMode, 'image_text');
  assert.equal(received[0].captureRequested, true);
  assert.match(replies[0], /图纸核对.*北山展厅[\s\S]*确认图片日程/u);
  assert.doesNotMatch(replies[0], /^已添加|^记好了/u);
  activeTarget = { ...target, id: 'changed-default-calendar' };
  await bridge({ ...route, messageId: 'confirm-1', text: '确认图片日程' });
  assert.equal(writes.length, 1);
  assert.deepEqual(bound, [target]);
  assert.equal(writes[0].startTime, '14:25');
  assert.match(replies[1], /图纸核对/u);
  await bridge({ ...route, messageId: 'confirm-2', text: '确认图片日程' });
  assert.equal(writes.length, 1);
  await bridge({ ...route, messageId: 'image-2', text: '[图片]', mediaType: 'image/png', loadMedia: async () => png });
  now += 10 * 60_000;
  await bridge({ ...route, messageId: 'confirm-expired', text: '确认图片日程' });
  assert.match(replies.at(-1), /草案已经过期/u);
  assert.equal(writes.length, 1);
});

test('微信一图多场可按编号确认并微调时间，原日历、选中场次和回执逐一核对', async t => {
  const f = await fixture(t), modules = await loadLegacyCore(legacyDirectory), repository = createMemoryRepository();
  const scope = { tenantId: 'fixture-team', userId: 'grouped-image' };
  const secret = 'synthetic-only-image-channel-secret';
  const now = Date.parse('2027-05-09T08:00:00+08:00');
  const date = '2027-05-10', writes = [], replies = [];
  const originalTarget = { id: 'calendar-for-this-image', timezone: 'Asia/Shanghai' };
  let activeTarget = originalTarget;
  const meeting = (title, startTime, endTime) => ({ title, date, startTime, endTime, startTimeEvidence: startTime });
  const planned = [meeting('核对看板', '09:10', '09:30'), meeting('展厅彩排', '14:25', '14:50'), meeting('设备交接', '17:10', '17:40')];
  const ocr = planned.map(event => `${event.title} ${date} ${event.startTime}—${event.endTime}`).join('\n\n');
  const core = createNaviCore({ repository, modules, clock: () => new Date(now).toISOString(),
    calendarDirectory: {
      async getDefaultTarget() { return activeTarget; },
      async bindAdapter(_scope, { target }) {
        return {
          async listEvents() { return { ok: true, data: [], complete: true }; },
          async createEvent(event) {
            writes.push({ target, event });
            return { ok: true, data: { id: 'fixture-image-event-' + writes.length, title: event.title,
              start: `${event.date} ${event.startTime}`, end: `${event.date} ${event.endTime}` } };
          },
        };
      },
    },
    async complete(payload) {
      const request = JSON.parse(payload.messages.find(message => message.role === 'user').content);
      if (!payload.tools) return { model: 'synthetic', choices: [{ message: { role: 'assistant', content: JSON.stringify({
        scope: 'scheduling', outcomeStates: (request.operations || []).map(({ operationId, state }) => ({ operationId, state })), paragraphs: [],
      }) } }] };
      const choose = (name, args) => {
        assert.ok(payload.tools.some(tool => tool.function.name === name));
        return { model: 'synthetic', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'synthetic-image-model-call', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        } }] };
      };
      if (request.inputOrigin.type === 'image_text') return choose('select_calendar_create_events', { events: planned });
      if (request.text === '彩排改到15:30') return choose('select_calendar_create_event', meeting('展厅彩排', '15:30', '15:55'));
      if (request.text === '明天的安排') return choose('select_calendar_list_events', { date });
      const ref = request.confirmationCandidates.find(item => item.kind === 'image')?.ref;
      if (!ref) return choose('select_assistant_reply', { kind: 'acknowledge' });
      const items = request.text === '只加第4场' ? [{ number: 4 }]
        : request.text === '加第1、2场。第二场改到三点半' ? [{ number: 1 }, { number: 2, startTime: '15:30', startTimeEvidence: '三点半' }] : undefined;
      return choose('select_calendar_confirm_image_preview', { confirmed: true, confirmationRef: ref, ...(items ? { items } : {}) });
    },
  });
  const verify = createWechatVerifier({ secrets: async () => secret, clock: () => now });
  const api = createApplication({ core, identity: { async resolveWechat({ envelope }) {
    await verify(envelope);
    return { scope, authorization: { kind: 'wechat', id: 'fixture-binding' } };
  } } });
  const resolveMedia = await createTrustedMediaResolver({ mediaDirectories: [], vision: f.vision,
    fetch: async () => Response.json({ choices: [{ message: { content: ocr } }] }) });
  const bridge = await createNextDirectWeixinBridge({ endpoint: 'http://127.0.0.1/api', legacyDirectory, journalPath: path.join(f.dir, 'group-journal.json'),
    secretSource: async () => secret, now: () => now, resolveMedia, fetch: async (_url, request) => Response.json(await api.request(JSON.parse(request.body))) });
  const route = { accountId: 'fixture-bot', senderId: 'fixture-sender', send: async reply => replies.push(reply) };
  const send = (messageId, text) => bridge({ ...route, messageId, text });
  const image = messageId => bridge({ ...route, messageId, text: '都直接加进日历', mediaType: 'image/png', loadMedia: async () => png });
  await image('preview-multi');
  assert.match(replies.at(-1), /1\. .*核对看板[\s\S]*2\. .*展厅彩排[\s\S]*3\. .*设备交接/u);
  assert.equal(writes.length, 0);
  activeTarget = { ...originalTarget, id: 'new-default-calendar' };
  await send('generic-create-from-preview', '彩排改到15:30');
  assert.match(replies.at(-1), /截图里的安排/u);
  await send('invalid-selection', '只加第4场');
  assert.match(replies.at(-1), /有 3 场/u);
  assert.equal(writes.length, 0);
  await send('natural-confirm', '加第1、2场。第二场改到三点半');
  assert.equal(writes.length, 2);
  assert.ok(writes.every(write => write.target.id === originalTarget.id));
  assert.deepEqual(writes.map(({ event }) => [event.title, event.startTime, event.endTime]),
    [['核对看板', '09:10', '09:30'], ['展厅彩排', '15:30', '15:55']]);
  assert.match(replies.at(-1), /15:30.*15:55.*展厅彩排|展厅彩排.*15:30.*15:55/u);
  await send('natural-confirm', '加第1、2场。第二场改到三点半');
  await send('confirmation-again', '加进去');
  assert.equal(writes.length, 2);

  await image('preview-missing-binding');
  const sessionId = 'session_' + createHash('sha256').update(JSON.stringify('default')).digest('hex');
  await repository.transaction(scope, async tx => {
    const session = await tx.get('core_state', sessionId), bindings = { ...session.data.bindings };
    delete bindings.pending_image_draft;
    await tx.put('core_state', sessionId, { ...session.data, bindings }, { expectedRevision: session.revision });
  });
  await send('calendar-read-with-orphan-draft', '明天的安排');
  await send('confirmation-with-orphan-draft', '加进去');
  assert.match(replies.at(-1), /原来的日历/u);
  assert.equal(writes.length, 2);
});
