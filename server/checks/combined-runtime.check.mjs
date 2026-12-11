// 用两个独立微信身份和合成日历验证单进程的排队、提醒、复制与重启。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createNextDirectWeixinBridge } from '../next/channels/direct-bridge.mjs';
import { signWechatEnvelope } from '../next/channels/wechat.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createCoreStores } from '../next/core/stores.mjs';
import { createOwnerRuntime } from '../next/deployment/owner-host.mjs';
import { plannedServices, validatePlan } from '../next/operations/contracts.mjs';
import { createReceiver } from '../openclaw-weixin/receive.mjs';

const legacyDirectory = fileURLToPath(new URL('../next/legacy/', import.meta.url));
const modules = await loadLegacyCore(legacyDirectory);
const timezone = 'Asia/Shanghai';
const date = '2026-12-12';
const password = 'isolated-test-password-731!';
const capabilities = { create: true, update: true, delete: true };
const owner = { accountId: 'syntheticowner-im-bot', senderId: 'syntheticowner@im.wechat', secret: 'owner-fixture-only-secret' };
const friend = { accountId: 'syntheticfriend-im-bot', senderId: 'syntheticfriend@im.wechat', secret: 'friend-fixture-only-secret' };
const workerRoles = ['chat-worker', 'notification-worker', 'sync-worker'];

// 只在本进程的合成日历上提供真实格式的读写回执。
function fixtureCalendars() {
  const users = new Map(), copies = [];
  const target = (hex, provider) => {
    const id = 'cal_' + hex.repeat(64);
    return { id, calendarId: id, provider, timezone, name: provider, writable: true, capabilities };
  };
  const left = target('a', 'feishu'), right = target('b', 'caldav');
  const events = new Map();
  return {
    users, copies, left, right,
    setEvents(scope, calendar, rows) { events.set(scope.userId + ':' + calendar.id, rows); },
    async listCalendars(scope) { assert.ok(users.has(scope.userId)); return [left, right]; },
    async getDefaultTarget(scope) { assert.ok(users.has(scope.userId)); return left; },
    async bindAdapter(scope, { target = left, beforeWrite } = {}) {
      assert.ok(users.has(scope.userId));
      const id = typeof target === 'string' ? target : target.calendarId;
      const key = scope.userId + ':' + id;
      return {
        target: id === right.id ? right : left,
        async listEvents() { return { ok: true, complete: true, data: events.get(key) || [] }; },
        async createEvent(draft) {
          assert.equal(id, right.id);
          assert.equal(users.get(scope.userId), 'owner');
          await beforeWrite();
          const event = { id: 'synthetic-copy', ...draft, start: draft.date + ' ' + draft.startTime, end: draft.date + ' ' + draft.endTime };
          events.set(key, [...(events.get(key) || []), event]);
          copies.push(event);
          return { ok: true, data: event };
        },
        updateEvent: assert.fail, deleteEvent: assert.fail,
      };
    },
  };
}

// 通过正式身份服务绑定测试邮箱和合成微信。
async function account(app, label, channel, now, credentials) {
  const email = label + '@combined.example.test';
  await app.application.request({ action: 'register', input: { email, password, displayName: label } });
  const credential = credentials.get(email);
  assert.ok(credential);
  await app.application.request({ action: 'verify_email', input: { token: credential } });
  const session = await app.application.request({ action: 'login', input: { email, password } });
  const settings = await app.application.request({ action: 'wechat_bind_start', input: {
    receivingAccountId: channel.accountId, platformUserId: channel.senderId,
  } }, { token: session.token });
  const binding = await app.application.request({ action: 'wechat_bind_claim', input: {
    bindingToken: settings.bindingToken, envelope: signed(channel, 'bind', 'binding-fixture', now),
  } });
  assert.deepEqual(binding.scope, session.scope);
  return { ...session, bindingId: binding.bindingId };
}

// 同一个编号经不同账号验签时，只能读到各自的回执。
function signed(channel, messageId, text, timestamp) {
  return signWechatEnvelope({ receivingAccountId: channel.accountId, platformUserId: channel.senderId,
    conversationId: 'default', messageId, text, timestamp }, channel.secret);
}

// 测试只在本机回环调用，返回 HTTP 状态和业务结果。
async function http(endpoint, action, input, token) {
  const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json',
    ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify({ action, input }) });
  return { status: response.status, body: await response.json() };
}

test('单进程的双路微信、后台提醒与复制可在重启前后共用同一仓库', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'navi-isolated-combined-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = Date.parse(date + 'T09:00:00+08:00');
  const calendars = fixtureCalendars(), sent = [], errors = [], credentials = new Map();
  const host = { version: 1, legacy: { envFile: join(directory, 'unused'), bindingsFile: join(directory, 'unused') } };
  const config = {
    version: 1, role: 'combined', legacyDirectory, http: { host: '127.0.0.1', port: 0 },
    repository: { type: 'file', directory: join(directory, 'repository') },
    secretsDirectory: join(directory, 'secrets'), model: { envFile: join(directory, 'unused'), grantsFile: join(directory, 'grants.json') },
    operations: { heartbeatDirectory: join(directory, 'heartbeat') },
    queue: { intervalMs: 100, wechatDebounceMs: 0 }, sync: { enabled: true, intervalMs: 1000 },
    reminders: { enabled: true, workerId: 'fixture-reminders' }, memoryDream: { enabled: false },
  };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let modelCalls = 0;
  const ports = {
    modules, calendars, now: () => now, legacyCalendarFactory: assert.fail,
    onError: ({ code }) => errors.push(code),
    wechatSecretSource: async id => [owner, friend].find(channel => channel.accountId === id)?.secret,
    onCredentialIssued: async value => credentials.set(value.email, value.token),
    async sendReminder(request) { sent.push(request); return { status: 'sent', receipt: { attemptId: request.attemptId } }; },
    async complete(payload) {
      modelCalls++;
      const context = JSON.parse(payload.messages.find(message => message.role === 'user').content);
      if (context.text === '重启回执检查') { entered.resolve(); await release.promise; }
      return { model: 'fixture', choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
        id: 'read-' + modelCalls, type: 'function', function: { name: 'select_calendar_list_events', arguments: JSON.stringify({ date }) },
      }] }, finish_reason: 'tool_calls' }] };
    },
  };
  let app;
  try {
    app = await createOwnerRuntime(config, host, ports);
    const address = await app.start(), endpoint = 'http://127.0.0.1:' + address.port + '/api';
    assert.deepEqual(await (await fetch(endpoint.replace('/api', '/health'))).json(), { ok: true, service: 'navi-next' });
    const a = await account(app, 'owner', owner, now, credentials), b = await account(app, 'friend', friend, now, credentials);
    assert.notDeepEqual(a.scope, b.scope);
    await writeFile(config.model.grantsFile, JSON.stringify({ version: 1,
      grants: [a, b].map(member => ({ ...member.scope, enabled: true })) }), { mode: 0o600 });
    calendars.users.set(a.scope.userId, 'owner');
    calendars.users.set(b.scope.userId, 'friend');
    const local = (id, title) => ({ id, title, start: date + ' 14:00', end: date + ' 15:00' });
    calendars.setEvents(a.scope, calendars.left, [local('only-owner', '北馆灯光核对')]);
    calendars.setEvents(b.scope, calendars.left, [local('only-friend', '南馆展板校样')]);
    const bridge = await createNextDirectWeixinBridge({ endpoint, legacyDirectory, journalPath: join(directory, 'journal.json'),
      secretSource: ports.wechatSecretSource, now: ports.now, pollIntervalMs: 25 });
    const mainReplies = [], friendReplies = [];
    const primary = await bridge.accept({ accountId: owner.accountId, senderId: owner.senderId, messageId: 'id:17',
      text: '看今天日程', send: async reply => mainReplies.push(reply) });
    let receiverState;
    const pollFriend = createReceiver({ pairing: friend, bridge,
      async getUpdates(cursor) {
        return { ret: 0, get_updates_buf: 'fixture-cursor', msgs: cursor ? [] : [{
          from_user_id: friend.senderId, to_user_id: 'syntheticfriend@im.bot', message_id: 17,
          context_token: 'friend-fixture-context', message_type: 1, item_list: [{ type: 1, text_item: { text: '看今天日程' } }],
        }] };
      },
      async sendReply(value) { friendReplies.push(value); },
      async readState() { return receiverState; },
      async writeState(value) { receiverState = value; },
      writeContext: async () => {},
    });
    await pollFriend();
    await primary.delivered;
    for (let polls = 0; !friendReplies.length && polls < 50; polls++) { await wait(20); await pollFriend(); }
    assert.equal(mainReplies.length, 1);
    assert.match(mainReplies[0], /北馆灯光核对/u);
    assert.doesNotMatch(mainReplies[0], /南馆展板校样/u);
    assert.equal(friendReplies.length, 1);
    assert.equal(friendReplies[0].to, friend.senderId);
    assert.equal(friendReplies[0].contextToken, 'friend-fixture-context');
    assert.match(friendReplies[0].text, /南馆展板校样/u);
    assert.doesNotMatch(friendReplies[0].text, /北馆灯光核对/u);

    const desktop = await http(endpoint, 'chat', { conversationId: 'desktop', messageId: 'desktop-read', text: '看今天日程' }, a.token);
    assert.equal(desktop.status, 200);
    assert.equal(desktop.body.status, 'complete');

    await app.repository.transaction(a.scope, tx => tx.put('core_user', 'reminder_owner', {
      mode: 'candidate', epoch: 'fixture-epoch', route: { bindingId: a.bindingId, receivingAccountId: owner.accountId,
        platformUserId: owner.senderId, conversationId: 'default' },
      notifications: { remindersEnabled: true },
    }));
    const stores = createCoreStores({ modules, repository: app.repository, scope: a.scope, clock: ports.now, timezone, todoRemindersEnabled: true });
    const todo = await stores.seedStore.add({ title: '送合成验收单', reminderAt: date + ' 10:00' });
    now = Date.parse(date + 'T10:00:00+08:00');
    assert.equal((await app.notificationWorker.sweep()).failed, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].target.bindingId, a.bindingId);
    assert.match(sent[0].payload.message, /送合成验收单/u);
    assert.equal((await stores.seedStore.getTodoReminder(todo.seedId)).status, 'sent');

    const preview = await app.sync.preview(a.scope, { leftCalendarId: calendars.left.id, rightCalendarId: calendars.right.id,
      range: { startDate: date, endDate: date } });
    await app.sync.confirm(a.scope, preview.pairId, { confirmed: true, previewVersion: preview.previewVersion });
    assert.equal((await app.syncWorker.sweep()).failed, 0);
    assert.equal(calendars.copies.length, 1);
    assert.equal(calendars.copies[0].title, '北馆灯光核对');
    for (const role of workerRoles) {
      const heartbeat = JSON.parse(await readFile(join(config.operations.heartbeatDirectory, role + '.json'), 'utf8'));
      assert.equal(heartbeat.processId, process.pid);
      assert.equal(heartbeat.role, role);
      assert.equal(heartbeat.failed, 0);
    }

    const envelope = signed(owner, 'restart-test', '重启回执检查', now);
    const accepted = await http(endpoint, 'wechat_message', { envelope });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.status, 'queued');
    await entered.promise;
    let stopped = false;
    const closing = app.close().then(() => { stopped = true; });
    await wait(20);
    assert.equal(stopped, false);
    release.resolve();
    await closing;

    app = await createOwnerRuntime(config, host, ports);
    const restarted = await app.start();
    const secondEndpoint = 'http://127.0.0.1:' + restarted.port + '/api';
    const completed = await http(secondEndpoint, 'wechat_status', { envelope });
    assert.equal(completed.body.status, 'complete');
    const count = modelCalls;
    const replay = await http(secondEndpoint, 'wechat_message', { envelope });
    assert.deepEqual(replay.body, completed.body);
    assert.equal(modelCalls, count);
    await app.notificationWorker.sweep();
    await app.syncWorker.sweep();
    assert.equal(sent.length, 1);
    assert.equal(calendars.copies.length, 1);
    assert.deepEqual(errors, []);
  } finally { release.resolve(); await app?.close(); }
});

test('合并运维计划只停一个宿主进程，仍要求同一进程产生三种心跳', () => {
  const api = 'navi-candidate';
  const plan = {
    version: 1, services: { api, workers: [], calendar: 'navi-calendar', transport: 'openclaw-gateway' },
    database: { configFile: '/fixture-db.json', container: 'navi-local-test' },
    backupDirectory: '/fixture-backups', secretsDirectory: '/fixture-secrets',
    calendarDirectory: '/fixture-calendar', certificateFile: '/fixture-certificate.pem', diskDirectory: '/fixture-disk',
    privateFiles: ['/fixture-combined.json'], publicFiles: [],
    runtimeFiles: [{ role: 'combined', service: api, filename: '/fixture-combined.json' }],
    heartbeatFiles: workerRoles.map(role => ({ role, service: api, maxAgeMs: 120000, filename: '/fixture-heartbeat/' + role + '.json' })),
  };
  assert.deepEqual(plannedServices(validatePlan(plan)), ['openclaw-gateway', api, 'navi-calendar']);
  const missingPulse = { ...plan, heartbeatFiles: plan.heartbeatFiles.slice(0, 2) };
  assert.throws(() => validatePlan(missingPulse), { code: 'INVALID_OPERATIONS_CONFIG' });
  const wrongRuntime = { ...plan, runtimeFiles: [{ ...plan.runtimeFiles[0], role: 'api' }] };
  assert.throws(() => validatePlan(wrongRuntime), { code: 'INVALID_OPERATIONS_SERVICE' });
  const overlapping = { ...plan, services: { ...plan.services, workers: ['navi-legacy-worker'] } };
  assert.throws(() => validatePlan(overlapping), { code: 'INVALID_OPERATIONS_SERVICE' });
});
