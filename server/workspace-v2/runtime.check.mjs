// 独立业务契约测试使用临时文件和内存连接器，不访问真实账户，不删除任何文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceRuntime } from './index.mjs';

// 每个测试创建单独目录，并保存调用记录供断言核对。
async function fixture(options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'navi-v2-test-'));
  const secrets = new Map(), calls = [], messages = [];
  const secretStore = { get: async id => secrets.get(id), set: async (id, value) => secrets.set(id, structuredClone(value)) };
  let writes = 0;
  const connectorFactory = account => ({
    async discover() { if (account.credentials.failDiscovery) throw new Error('授权失败'); return [{ id: account.credentials.url || 'remote-one', name: account.name, writable: account.provider !== 'ics', url: account.credentials.url }]; },
    async list(input) { calls.push({ kind: 'list', account, ...input }); if (account.credentials.failList) throw new Error('授权过期'); return options.events || []; },
    async create(input) { calls.push({ kind: 'create', account, ...input }); writes++; if (options.failWrite) throw new Error('连接中断'); return { id: `created-${writes}`, ...input.event }; },
  });
  const model = options.noModel ? undefined : async (input, mode) => { if(mode.task === 'preference') return JSON.stringify({scope:'scheduling',accepted:true}); messages.push({ input, mode }); const result = typeof options.output === 'function' ? JSON.parse(options.output(input)) : options.output || { answer: 'help' }; return JSON.stringify({scope:'scheduling',...result}); };
  const runtime = await createWorkspaceRuntime({ directory, secretStore, connectorFactory, model, microsoftStart: options.microsoftStart, microsoftPoll: options.microsoftPoll });
  const request = (action, input = {}) => runtime.request({ action, input });
  const connect = async (provider = 'feishu', extra = {}) => {
    const result = await request('account_connect', { provider, credentials: { ...extra }, name: provider }); assert.equal(result.ok, true, JSON.stringify(result)); return result;
  };
  return { request, connect, calls, messages, directory, secrets, secretStore, connectorFactory };
}

// 状态与凭据隔离，公共URL即使含令牌也不出现在公开状态文件。
test('连接发现成功后保存账户，URL和凭据留在密钥槽', async () => {
  const f = await fixture(); const c = await f.connect('caldav', { url: 'https://example.com/private?token=secret', password: 'password' });
  const status = await f.request('status'); const disk = await fs.readFile(path.join(f.directory, 'workspace.json'), 'utf8');
  assert.equal(status.accounts.length, 1); assert.equal(status.calendars[0].writable, true);
  assert(!JSON.stringify(status).includes('secret')); assert(!disk.includes('password')); assert(!disk.includes('example.com'));
  const w = await f.request('workspace', { startDate: '2026-10-23', endDate: '2026-10-23' });
  assert.equal(w.complete, true); assert.equal(f.calls[0].endDate, '2026-10-24'); assert.equal(f.calls[0].calendar.id, 'https://example.com/private?token=secret');
  assert.equal(c.calendars.length, 1);
});

test('失败的账户发现不会保留假账户', async () => {
  const f = await fixture(); assert.equal((await f.request('account_connect', { provider: 'feishu', credentials: { failDiscovery: true } })).ok, false);
  assert.equal((await f.request('status')).accounts.length, 0); assert.equal(f.secrets.size, 0);
});

test('公共订阅只读，默认写入必须选择可写目标', async () => {
  const f = await fixture(); const c = await f.connect('ics', { url: 'https://example.com/a.ics' });
  assert.equal((await f.request('preferences_save', { defaultCalendarId: c.calendars[0].id })).ok, false);
  assert.equal((await f.request('event_preview', { calendarId: c.calendars[0].id, event: { title: '会', start: '2026-10-24T09:00', end: '2026-10-24T10:00' } })).ok, false);
});

test('日程预览不写入，确认绑定原目标且重复确认不重复创建', async () => {
  const f = await fixture(); const a = await f.connect(); const b = await f.connect('caldav');
  await f.request('preferences_save', { defaultCalendarId: a.calendars[0].id });
  const draft = await f.request('event_preview', { event: { title: '会议', start: '2026-10-24T09:00', end: '2026-10-24T10:00' } });
  assert.equal(f.calls.length, 0); assert.equal(draft.ok, true);
  await f.request('preferences_save', { defaultCalendarId: b.calendars[0].id });
  assert.equal((await f.request('event_commit', { token: draft.token })).ok, false);
  const receipt = await f.request('event_commit', { token: draft.token, confirmed: true }); assert.equal(receipt.ok, true);
  assert.equal(receipt.calendarId, a.calendars[0].id); assert.equal(f.calls[0].account.id, a.account.id);
  assert.equal((await f.request('event_commit', { token: draft.token, confirmed: true })).duplicate, true); assert.equal(f.calls.length, 1);
});

test('断线回执保留未知状态，不自动重试', async () => {
  const f = await fixture({ failWrite: true }); const c = await f.connect(); await f.request('preferences_save', { defaultCalendarId: c.calendars[0].id });
  const d = await f.request('event_preview', { event: { title: '会', start: '2026-10-24T09:00', end: '2026-10-24T10:00' } });
  const r = await f.request('event_commit', { token: d.token, confirmed: true }); assert.equal(r.status, 'uncertain');
  await f.request('event_commit', { token: d.token, confirmed: true }); assert.equal(f.calls.length, 1);
});

test('日历读取失败显式保留来源错误', async () => {
  const f = await fixture(); await f.connect('feishu', { failList: true });
  const result = await f.request('workspace', { startDate: '2026-10-23', endDate: '2026-10-23' });
  assert.equal(result.ok, true); assert.equal(result.complete, false); assert.equal(result.sourceErrors.length, 1);
});

test('Focus权限由代码限制，普通聊天不执行模型建议', async () => {
  const f = await fixture({ output: { reply: '已创建', todos: [{ title: '越权' }] } });
  assert.equal((await f.request('chat', { focus: 'general', text: '保存任务' })).ok, false);
  assert.equal((await f.request('status')).todos.length, 0);
});

test('待办草案保留多项输入，确认后保存且分组可更新', async () => {
  const f = await fixture({ output: { todos: [{ title: '买药' }, { title: '写报告', priority: 3 }] } });
  const draft = await f.request('chat', { focus: 'todo', text: '买药，写报告' });
  assert.equal(draft.ok, true); assert.equal(draft.drafts[0].kind, 'todo'); assert.equal((await f.request('status')).todos.length, 0);
  const r = await f.request('todo_commit', { token: draft.token, confirmed: true }); assert.equal(r.todos.length, 2);
  assert.equal((await f.request('todo_commit', { token: draft.token, confirmed: true })).duplicate, true);
  const group = await f.request('group_save', { name: '工作' }); const moved = await f.request('todo_update', { id: r.todos[1].id, groupId: group.group.id, status: 'completed' });
  assert.equal(moved.todo.groupId, group.group.id); assert.equal(moved.todo.status, 'completed');
});

test('立即创建和原文输入模式均可保存，非法模式拒绝', async () => {
  const f = await fixture({ output: { todos: [{ title: '任务一' }, { title: '任务二' }] } });
  assert.equal((await f.request('preferences_save', { inputMode: 'direct' })).ok, true);
  assert.equal((await f.request('chat', { focus: 'todo', text: '一和二' })).todos.length, 2);
  assert.equal((await f.request('preferences_save', { inputMode: 'raw' })).ok, true);
  assert.equal((await f.request('todo_save', { title: '保留原文。' })).ok, true);
  assert.equal((await f.request('preferences_save', { inputMode: 'invalid' })).ok, false);
});

test('资料和启用记忆进入模型上下文，关闭记忆不会继续注入', async () => {
  const f = await fixture(); await f.request('profile_save', { name: '小航', instructions: '回复简短' });
  const memory = await f.request('memory_save', { text: '午后不喝咖啡' });
  await f.request('chat', { focus: 'general', text: '怎么安排休息', mode: 'thinking' });
  assert(JSON.stringify(f.messages[0].input).includes('午后不喝咖啡')); assert(JSON.stringify(f.messages[0].input).includes('回复简短')); assert.equal(f.messages[0].mode.mode, 'thinking');
  await f.request('memory_save', { id: memory.memory.id, enabled: false });
  await f.request('chat', { focus: 'general', text: '还有呢' });
  assert(!JSON.stringify(f.messages[1].input).includes('午后不喝咖啡')); assert(JSON.stringify(f.messages[1].input).includes('怎么安排休息'));
});

test('记忆 Focus 明确请求才保存，未配置模型返回真实提示', async () => {
  const f = await fixture({ noModel: true });
  assert.equal((await f.request('chat', { focus: 'memory', text: '记住：我周三健身' })).ok, false);
  assert.equal((await f.request('status')).memories.length, 0);
  assert.equal((await f.request('chat', { focus: 'general', text: '帮我安排' })).ok, false);
});

test('ICS交换保持全天日期且预览不写入，拒绝静默丢掉重复规则', async () => {
  const f = await fixture(); const c = await f.connect(); await f.request('preferences_save', { defaultCalendarId: c.calendars[0].id });
  const ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:example\r\nDTSTART;VALUE=DATE:20261024\r\nDTEND;VALUE=DATE:20261025\r\nSUMMARY:休息\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const preview = await f.request('ics_preview', { text: ics }); assert.equal(preview.ok, true); assert.equal(preview.events[0].allDay, true); assert.equal(f.calls.length, 0);
  const receipt = await f.request('ics_commit', { token: preview.token, confirmed: true }); assert.equal(receipt.ok, true);
  const repeat = await f.request('ics_preview', { text: ics.replace('SUMMARY:休息', 'RRULE:FREQ=DAILY;COUNT=2\r\nSUMMARY:休息') }); assert.equal(repeat.ok, false); assert(repeat.errors.length);
  const exported = await f.request('ics_export', { startDate: '2026-10-24', endDate: '2026-10-24' }); assert.equal(exported.ok, true); assert(exported.text.includes('BEGIN:VCALENDAR'));
});

test('微软设备登录不公开令牌，重复轮询只创建一次账户', async () => {
  const f = await fixture({ microsoftStart: async () => ({ deviceCode: 'private-code', userCode: 'ABCD', verificationUri: 'https://microsoft.com/devicelogin', expiresIn: 900, interval: 5 }), microsoftPoll: async () => ({ status: 'complete', credentials: { clientId: 'client', accessToken: 'private-token' } }) });
  const start = await f.request('account_microsoft_start', { clientId: 'client' }); assert.equal(start.ok, true); assert(!JSON.stringify(start).includes('private-code'));
  assert.equal((await f.request('account_microsoft_poll', { loginId: start.loginId })).ok, true);
  assert.equal((await f.request('account_microsoft_poll', { loginId: start.loginId })).ok, true);
  const status = await f.request('status'); assert.equal(status.accounts.length, 1); assert(!JSON.stringify(status).includes('private-token'));
});

test('拒绝原服务目录与相对目录', async () => {
  await assert.rejects(createWorkspaceRuntime({ directory: '/opt/navi-calendar/desktop', secretStore: { get() {}, set() {} } }), /独立/);
  await assert.rejects(createWorkspaceRuntime({ directory: 'relative', secretStore: { get() {}, set() {} } }), /独立/);
});

test('规划签名绑定目标日历，修改和确认复用独立回执', async () => {
  const f = await fixture({ output: { kind: 'plan', tasks: [{ taskId: 'report', title: '写报告', durationMinutes: 60, priority: 3 }] } });
  const a = await f.connect(), b = await f.connect('caldav');
  await f.request('preferences_save', { defaultCalendarId: a.calendars[0].id });
  const plan = await f.request('plan', { date: '2099-10-24', startTime: '09:00', endTime: '18:00', breakStart: '12:00', breakEnd: '13:00', bufferMinutes: 10, instructions: '写报告一小时' });
  assert.equal(plan.ok, true, JSON.stringify(plan)); assert.equal(plan.plan.items.length, 1); assert.equal(plan.calendarId, a.calendars[0].id);
  await f.request('preferences_save', { defaultCalendarId: b.calendars[0].id });
  const edited = await f.request('plan_edit', { token: plan.token, changes: [{ taskId: 'report', durationMinutes: 90 }] });
  assert.equal(edited.ok, true, JSON.stringify(edited)); assert.equal(edited.calendarId, a.calendars[0].id); assert.equal(edited.plan.items[0].endTime, '10:30');
  const receipt = await f.request('plan_commit', { token: edited.token, confirmed: true }); assert.equal(receipt.ok, true, JSON.stringify(receipt));
  const writes = f.calls.filter(call => call.kind === 'create'); assert.equal(writes.length, 1); assert.equal(writes[0].account.id, a.account.id);
  assert.equal((await f.request('plan_commit', { token: edited.token, confirmed: true })).duplicate, true);
});

test('读取不完整时规划拒绝生成和写入', async () => {
  const f = await fixture({ output: { kind: 'plan', tasks: [{ taskId: 'task', title: '任务', durationMinutes: 30, priority: 2 }] } });
  const c = await f.connect('feishu', { failList: true }); await f.request('preferences_save', { defaultCalendarId: c.calendars[0].id });
  const result = await f.request('plan', { date: '2099-10-24', startTime: '09:00', endTime: '18:00', breakStart: '12:00', breakEnd: '13:00', bufferMinutes: 10, instructions: '任务半小时' });
  assert.equal(result.ok, false); assert.equal(f.messages.length, 0); assert.equal(f.calls.filter(call => call.kind === 'create').length, 0);
});

test('重启读取独立状态和持久签名，篡改签名不执行', async () => {
  const f = await fixture(); const c = await f.connect(); await f.request('preferences_save', { defaultCalendarId: c.calendars[0].id });
  const d = await f.request('event_preview', { event: { title: '会议', start: '2099-10-24T09:00', end: '2099-10-24T10:00' } });
  const runtime = await createWorkspaceRuntime({ directory: f.directory, secretStore: f.secretStore, connectorFactory: f.connectorFactory });
  assert.equal((await runtime.request({ action: 'status' })).accounts.length, 1);
  const [body, signature] = d.token.split('.');
  const tampered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), event: { title: '篡改' } })).toString('base64url') + '.' + signature;
  assert.equal((await runtime.request({ action: 'event_commit', input: { token: tampered, confirmed: true } })).ok, false);
  assert.equal((await runtime.request({ action: 'event_commit', input: { token: d.token, confirmed: true } })).ok, true);
});

test('待办输入选择覆盖模型默认，非法分组在模型调用前拒绝', async () => {
  const f = await fixture({ output: { todos: [{ title: '报告', groupId: 'inbox', priority: 1 }] } });
  const group = await f.request('group_save', { name: '工作' });
  const result = await f.request('chat', { focus: 'todo', text: '写报告', groupId: group.group.id, priority: 3 });
  assert.equal(result.draft.todos[0].groupId, group.group.id); assert.equal(result.draft.todos[0].priority, 3);
  assert(JSON.stringify(f.messages[0].input).includes('todoInputDefaults'));
  const invalid = await f.request('chat', { focus: 'todo', text: '写报告', groupId: 'forged' }); assert.equal(invalid.ok, false); assert.equal(f.messages.length, 1);
});

test('日历 Focus 先传日期参考与目标，查询后保留来源错误', async () => {
  const f = await fixture({output:{query:{startDate:'2026-10-23',endDate:'2026-10-29'},answer:'agenda'}}); const c = await f.connect('feishu', { failList: true });
  await f.request('preferences_save', { defaultCalendarId: c.calendars[0].id });
  const result = await f.request('chat', { focus: 'calendar', text: '本周安排', startDate: '2026-10-23', endDate: '2026-10-29' }); assert.equal(result.ok, true);
  const context = JSON.parse(f.messages[0].input.at(-1).content).calendar;
  assert.equal(context.selectedRange.startDate, '2026-10-23'); assert.equal(context.selectedRange.endDate, '2026-10-29'); assert.equal(context.defaultCalendarId, c.calendars[0].id);
  assert.equal(context.calendars.length, 1); assert.equal(context.dataLoaded,false); assert.equal(result.facts.failedSources,1); assert.equal(result.facts.complete,false); assert.match(result.reply,/不能确认/);
});

test('回执不转发上游私密地址和远端编号', async () => {
  const f = await fixture(); const c = await f.connect('caldav', { url: 'https://example.com/secret-token' });
  const preview = await f.request('event_preview', { calendarId: c.calendars[0].id, event: { title: '会', start: '2099-10-24T09:00', end: '2099-10-24T10:00' } });
  const receipt = await f.request('event_commit', { token: preview.token, confirmed: true });
  assert.equal(receipt.ok, true); assert.equal(receipt.results[0].calendarId, c.calendars[0].id);
  assert(!JSON.stringify(receipt).includes('created-1')); assert(!JSON.stringify(receipt).includes('secret-token'));
});

test('日期按真实时区比较，拒绝不存在的日期和夏令时歧义', async () => {
  const f = await fixture(); const c = await f.connect();
  const preview = event => f.request('event_preview', { calendarId: c.calendars[0].id, event: { title: '时区测试', ...event } });
  assert.equal((await preview({ start: '2099-10-24T09:00:00+08:00', end: '2099-10-24T02:00:00Z' })).ok, true);
  assert.equal((await preview({ start: '2099-10-24T09:00:00+08:00', end: '2099-10-24T08:30:00+08:00' })).ok, false);
  assert.equal((await preview({ start: '2026-02-30T09:00:00Z', end: '2026-03-03T10:00:00Z' })).ok, false);
  assert.equal((await preview({ start: '2026-11-01T01:30', end: '2026-11-01T02:30', timezone: 'America/New_York' })).ok, false);
});

test('规划保留真实待办来源编号且确认不会删除来源待办', async () => {
  const f = await fixture({ output: messages => {
    const context = JSON.parse(messages.at(-1).content);
    return JSON.stringify({ kind: 'plan', tasks: [{ taskId: 'source-task', title: context.workspace.todos[0].title, sourceId: context.workspace.todos[0].id, durationMinutes: 30, priority: 2 }] });
  } });
  const c = await f.connect(); await f.request('preferences_save', { defaultCalendarId: c.calendars[0].id });
  const todo = await f.request('todo_save', { title: '准备材料' });
  const plan = await f.request('plan', { date: '2099-10-24', startTime: '09:00', endTime: '18:00', breakStart: '12:00', breakEnd: '13:00', bufferMinutes: 10, instructions: '安排我的待办' });
  assert.equal(plan.ok, true, JSON.stringify(plan)); assert.equal(plan.plan.items[0].sourceId, todo.todo.id);
  const result = await f.request('plan_commit', { token: plan.token, confirmed: true }); assert.equal(result.ok, true);
  const state = await f.request('status'); assert.equal(state.todos.length, 1); assert.equal(state.todos[0].id, todo.todo.id); assert.equal(state.todos[0].status, 'active');
});
