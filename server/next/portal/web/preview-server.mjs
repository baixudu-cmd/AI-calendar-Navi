// 仅用于本地页面核验的合成宿主，不读取真实账户、日历、凭据或服务器配置。
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url)), assets = new Set(['app.mjs', 'client.mjs', 'model.mjs', 'view.mjs', 'styles.css']);
const fixture = {
  accounts: [{ id: 'synthetic-feishu-account', name: '工作日历', provider: 'feishu' }, { id: 'synthetic-apple-account', name: '苹果日历', provider: 'caldav' }],
  calendars: [{ id: 'synthetic-feishu', accountId: 'synthetic-feishu-account', name: '工作日历', writable: true, provider: 'feishu' }, { id: 'synthetic-apple', accountId: 'synthetic-apple-account', name: '个人日历', writable: true, provider: 'caldav' }],
  notifications:{available:true,connected:true,remindersEnabled:true,morningEnabled:true,eveningEnabled:true,morningTime:'08:30',eveningTime:'20:30',timezone:'Asia/Shanghai'}, defaultCalendarId: 'synthetic-feishu', account: { lifecycle: 'active' }, sync: { available: true, canEnable: true, pairs: [] }, usage: { usedCalls: 12, usedTokens: 5830, unknownUsageCalls: 1 },
};
const pair = { pairId: 'synthetic-pair', state: 'preview', previewVersion: 'synthetic-preview', range: { startDate: '2026-11-09', endDate: '2026-12-09' }, left: { calendarId: 'synthetic-feishu', name: '工作日历', provider: 'feishu', timezone: 'Asia/Shanghai' }, right: { calendarId: 'synthetic-apple', name: '个人日历', provider: 'caldav', timezone: 'Asia/Shanghai' }, summary: { supported: { left: 3, right: 2 }, unsupported: [{}], possibleDuplicates: [{}] }, conflicts: [] };
let state = structuredClone(fixture), requests = [];

// 合成响应不包含真实秘密，浏览器只访问回环预览地址。
function json(response, value, status = 200) { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); }
// 生成不同页面状态，便于真实浏览器检查手机布局。
function scenario(name) {
  state = structuredClone(fixture);
  requests = [];
  if (name.startsWith('hosted')) state.hosted = { available: true, created: false, connected: false, credentials: [] };
  if (name === 'empty') { state.accounts = []; state.calendars = []; state.defaultCalendarId = null; }
  if (['preview', 'disabled', 'conflict'].includes(name)) state.sync.pairs = [structuredClone(pair)];
  if (name === 'disabled') state.sync.canEnable = false;
  if (name === 'retry') state.connection = { provider: 'icloud', status: 'failed', retryable: true, connectionId: 'synthetic-connection', message: '苹果日历暂时没有连上，原来的日历还在。' };
  if (name === 'conflict') { state.sync.pairs[0].state = 'active'; state.sync.pairs[0].conflicts = [{ id: 'synthetic-conflict', revision: 1, kind: 'both_changed', message: '这场复盘在两边改成了不同时间，请你选一下。', left: { title: '项目复盘', start: '2026-11-11T06:00:00Z', end: '2026-11-11T07:00:00Z', location: '公司会议室' }, right: { title: '项目复盘', start: '2026-11-11T07:00:00Z', end: '2026-11-11T08:00:00Z', location: '公司会议室' }, choices: ['left', 'right', 'keep_both'] }]; }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'GET' && url.pathname === '/connect') { if (url.searchParams.has('scenario')) scenario(url.searchParams.get('scenario')); response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(await fs.readFile(path.join(root, 'index.html'))); return; }
  const asset = url.pathname.replace('/connect/assets/', '');
  if (request.method === 'GET' && assets.has(asset)) { response.writeHead(200, { 'Content-Type': asset.endsWith('.css') ? 'text/css' : 'text/javascript' }); response.end(await fs.readFile(path.join(root, asset))); return; }
  if (request.method === 'GET' && url.pathname === '/fixture/requests') { json(response, { requests }); return; }
  if (request.method !== 'POST') { response.writeHead(404); response.end(); return; }
  let body = ''; for await (const chunk of request) body += chunk;
  const input = JSON.parse(body);
  if (url.pathname === '/connect/session') { json(response, { ok: true, csrfToken: 'synthetic-csrf', view: state }); return; }
  if (url.pathname !== '/connect/api') { response.writeHead(404); response.end(); return; }
  requests.push({ action: input.action, hasPassword: typeof input.input?.appPassword === 'string', ...(input.action==='sync_preview'||input.action==='notifications_update'?{input:input.input}:{}) });
  if (input.action === 'hosted_ensure') { state.hosted = { ...state.hosted, available: true, created: true, connected: true, username: 'synthetic', serverUrl: 'https://calendar.example.test/', calendarUrl: 'https://calendar.example.test/synthetic/navi/' }; if (!state.calendars.some(value => value.id === 'synthetic-hosted')) { state.accounts.push({ id: 'synthetic-hosted-account', name: 'Navi 专属日历', provider: 'caldav' }); state.calendars.push({ id: 'synthetic-hosted', accountId: 'synthetic-hosted-account', name: 'Navi 专属日历', provider: 'caldav', writable: true }); } }
  if (['hosted_device_create', 'hosted_feed_create'].includes(input.action)) {
    const kind = input.action === 'hosted_device_create' ? 'device' : 'feed', credentialId = kind + '-' + (state.hosted.credentials.length + 1), label = input.input.label;
    state.hosted.credentials.push({ credentialId, label, kind, createdAt: '2026-11-09T06:00:00Z', status: 'active' });
    json(response, { ok: true, view: state, ...(kind === 'device' ? { credential: { credentialId, label, username: 'synthetic', password: 'synthetic-once-' + credentialId, serverUrl: state.hosted.serverUrl, calendarUrl: state.hosted.calendarUrl } } : { feed: { credentialId, label, url: 'https://calendar.example.test/feed/synthetic-once-' + credentialId + '.ics' } }) }); return;
  }
  if (input.action === 'hosted_revoke') { const selected = state.hosted.credentials.find(value => value.credentialId === input.input.credentialId); if (selected) selected.status = 'revoked'; }
  if (input.action === 'view') { json(response, { ok: true, view: state }); return; }
  if (input.action === 'set_default') state.defaultCalendarId = input.input.calendarId;
  if (input.action === 'connect_icloud') { state.accounts.push(structuredClone(fixture.accounts[1])); state.calendars.push(structuredClone(fixture.calendars[1])); state.connection = { provider: 'icloud', status: 'completed', message: '苹果日历已连接。' }; }
  if (input.action === 'retry_connection') state.connection = { provider: 'icloud', status: 'completed', message: '苹果日历已恢复连接。' };
  if (input.action === 'disconnect') { state.accounts = state.accounts.filter(item => item.id !== input.input.accountId); state.calendars = state.calendars.filter(item => item.accountId !== input.input.accountId); }
  if (input.action === 'sync_preview') state.sync.pairs = [{ ...structuredClone(pair), ...(input.input.window?{window:input.input.window,effectiveRange:pair.range}:{range:input.input.range}) }];
  if(input.action==='notifications_update')state.notifications={...state.notifications,...input.input};
  if (input.action === 'sync_confirm') state.sync.pairs[0].state = 'active';
  if (input.action === 'sync_pause') state.sync.pairs[0].state = 'paused';
  if (input.action === 'sync_resume') state.sync.pairs[0].state = 'active';
  if (input.action === 'sync_resolve') state.sync.pairs[0].conflicts = [];
  if (input.action === 'connect_feishu') { json(response, { ok: true, authorizeUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=synthetic' }); return; }
  json(response, { ok: true, view: state });
});
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/connect?scenario=empty#ticket=synthetic'));
process.once('SIGTERM', () => server.close()); process.once('SIGINT', () => server.close());
