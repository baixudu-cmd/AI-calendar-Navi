// 本人的专属日历通过成熟 CalDAV 后端创建，设备密码和订阅链接分别授权，原日历与默认目标保持原记录。
import { randomBytes, randomUUID } from 'node:crypto';
import { normalizeScope } from '../persistence/shared.mjs';
import { parseXml, descendants, successfulProps, textOf } from '../../calendar-connectors/xml.mjs';
import { HostedAccessError } from './access.mjs';
import { HostedBackendError } from './backend.mjs';
import { ConnectorError } from '../connectors/contracts.mjs';

const STATE = 'hosted_calendar_state', ID = 'main', SECRET = 'hosted-calendar:internal-v1';
const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';
const PROPFIND = `<?xml version="1.0" encoding="UTF-8"?><d:propfind ${NS}><d:prop><d:resourcetype/><d:current-user-privilege-set/></d:prop></d:propfind>`;
const MKCALENDAR = `<?xml version="1.0" encoding="UTF-8"?><c:mkcalendar ${NS}><d:set><d:prop><d:displayname>Navi专属日历</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`;

export class HostedCalendarError extends Error {
  // 公开提示不包含原始授权、后端正文或内部状态路径。
  constructor(code, message) { super(message); this.name = 'HostedCalendarError'; this.code = code; }
}
// 页面动作采用闭合字段，客户端不能选择个人范围、后端地址或内部凭据种类。
function fields(value, allowed) { if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw new HostedCalendarError('HOSTED_INVALID_INPUT', '请核对专属日历设置。'); }
// 设备名称只用于本人区分，不允许把复杂正文或控制字符保存为名称。
function label(value) { if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\x00-\x1f\x7f]/.test(value)) throw new HostedCalendarError('HOSTED_INVALID_LABEL', '请给这个连接起一个简短名称。'); return value.trim(); }
// 固定公共源不允许夹带身份或任意路径，回环HTTP仅用于显式开发环境。
function publicOrigin(value, development) { let url; try { url = new URL(value); } catch { throw new HostedCalendarError('HOSTED_INVALID_CONFIG', '专属日历地址尚未配置。'); } if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname) || url.protocol !== 'https:' && !(development && url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) throw new HostedCalendarError('HOSTED_INVALID_CONFIG', '专属日历地址配置无效。'); return url.origin; }
// 仅确认成功属性中的 CalDAV 集合，不把同名地址簿或普通文件当作日历。
function calendarCollection(response, resource, origin) { if (response.status !== 207) return false; const tree = parseXml(response.text); return descendants(tree, 'response').some(row => { let target; try { target = new URL(textOf(row, 'href'), origin); } catch { return false; } return target.origin === origin && !target.search && !target.hash && target.pathname === '/dav' + resource && successfulProps(row).some(prop => descendants(prop, 'resourcetype').some(type => descendants(type, 'collection').length > 0 && descendants(type, 'calendar').length > 0)); }); }

// 后端、身份与秘密存储均由宿主注入，不会自行搜索现有账号或模型令牌。
export function createHostedCalendarService({ repository, secretStore, calendars, access, backend, authorize, publicUrl, development = false, timezone = 'Asia/Shanghai', clock = Date.now, leaseMs = 120000 } = {}) {
  if (!repository?.read || !repository?.list || !repository?.transaction || !secretStore?.get || !secretStore?.set || !calendars?.registerAccount || !calendars?.listAccounts || !access?.calendarUsername || !access?.registerInternal || !access?.issue || !access?.list || !access?.revoke || !backend?.request || typeof authorize !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300000) throw new HostedCalendarError('HOSTED_INVALID_CONFIG', '专属日历服务尚未接通。');
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { throw new HostedCalendarError('HOSTED_INVALID_CONFIG', '专属日历时区无效。'); }
  const origin = publicOrigin(publicUrl, development);
  // 校验时钟使领取期限和保存条件可核对。
  function now() { const at = clock(); if (!Number.isSafeInteger(at) || at < 0) throw new HostedCalendarError('HOSTED_INVALID_CLOCK', '专属日历时钟暂时无法核对。'); return at; }
  // 先验证本人身份，再读取专属状态。
  async function actor(scope, context) { const owned = normalizeScope(scope); if (await authorize(owned, context) === false) throw new HostedCalendarError('HOSTED_UNAUTHORIZED', '请重新打开日历设置。'); return owned; }
  // 领取只占用本地短事务，后端网络和密文写入均在事务之外执行。
  async function claim(scope, username) {
    return repository.transaction(scope, async tx => {
      const row = await tx.get(STATE, ID), current = row?.data;
      if (current?.username && current.username !== username) throw new HostedCalendarError('HOSTED_STATE_INVALID', '专属日历记录需要核对。');
      if (current?.status === 'ready') return { ready: true, data: current };
      if (current?.leaseUntil > now()) throw new HostedCalendarError('HOSTED_BUSY', '我正在准备专属日历，请稍等。');
      const data = { ...(current || { version: 1, username, createdAt: now() }), status: 'preparing', generation: randomUUID(), leaseUntil: now() + leaseMs };
      await tx.put(STATE, ID, data, { expectedRevision: row?.revision || 0 }); return { data };
    });
  }
  // 最终保存前复查领取代际，旧处理不能覆盖新连接的状态。
  async function assertClaim(scope, generation) { const row = await repository.read(scope, STATE, ID); if (!row || row.data.generation !== generation || row.data.leaseUntil <= now() || row.data.status === 'ready') throw new HostedCalendarError('HOSTED_LEASE_LOST', '这次准备已经需要重新核对，请刷新后重试。'); }
  // 状态保存仍在同一代际内，失败不抹掉已经登记的账户编号。
  async function save(scope, generation, update) { return repository.transaction(scope, async tx => { const row = await tx.get(STATE, ID); if (!row || row.data.generation !== generation || row.data.leaseUntil <= now()) throw new HostedCalendarError('HOSTED_LEASE_LOST', '专属日历的处理状态已变化，请刷新后重试。'); return tx.put(STATE, ID, update(row.data), { expectedRevision: row.revision }); }); }
  // 内部连接密码先放固定加密槽，再幂等登记摘要，崩溃重启也沿用同一授权。
  async function internalCredentials(scope, context, username, generation) {
    let secret = await secretStore.get(scope, SECRET);
    if (!secret) { secret = { username, password: randomBytes(32).toString('base64url') }; await secretStore.set(scope, SECRET, secret, { beforeCommit: () => assertClaim(scope, generation) }); }
    if (secret.username !== username || typeof secret.password !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret.password)) throw new HostedCalendarError('HOSTED_INTERNAL_AUTH_INVALID', '专属日历的内部连接需要核对。');
    await actor(scope, context); await assertClaim(scope, generation);
    const issued = await access.registerInternal(scope, { requestId: 'navi-hosted-calendar-internal-v1', password: secret.password, label: 'Navi服务器连接' }, context);
    return { ...secret, credentialId: issued.credentialId };
  }
  // 创建前先读取真实类型；固定路径的重复创建只会返回已存在，不会生成第二个日历。
  async function ensureCollection(scope, context, username, generation) {
    const resource = `/${username}/calendar/`, initial = await backend.request({ username, path: resource, method: 'PROPFIND', headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: PROPFIND });
    if (initial.status === 207) { if (!calendarCollection(initial, resource, origin)) throw new HostedCalendarError('HOSTED_COLLECTION_CONFLICT', '这个位置已有其他内容，未覆盖。'); return; }
    if (initial.status !== 404) throw new HostedCalendarError('HOSTED_COLLECTION_UNAVAILABLE', '暂时无法核对专属日历，请稍后重试。');
    await actor(scope, context); await assertClaim(scope, generation);
    const principal = await backend.request({ username, path: `/${username}/`, method: 'MKCOL' });
    if (![201, 405].includes(principal.status)) throw new HostedCalendarError('HOSTED_COLLECTION_UNAVAILABLE', '暂时无法建立专属日历目录。');
    await actor(scope, context); await assertClaim(scope, generation);
    let created; try { created = await backend.request({ username, path: resource, method: 'MKCALENDAR', headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: MKCALENDAR }); } catch { /* 固定资源的未知创建先回读，不用新地址再次创建。 */ }
    if (created && ![201, 405].includes(created.status)) throw new HostedCalendarError('HOSTED_COLLECTION_UNAVAILABLE', '专属日历尚未确认创建，请先核对。');
    const confirmed = await backend.request({ username, path: resource, method: 'PROPFIND', headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: PROPFIND });
    if (!calendarCollection(confirmed, resource, origin)) throw new HostedCalendarError('HOSTED_CREATION_UNCERTAIN', '还没有确认专属日历创建结果，请刷新后核对。');
  }
  // 目录编号根据明确的外部资源匹配，不能靠账户名或日程名猜测对应关系。
  async function targetId(scope, accountId, calendarUrl) {
    let cursor = 0;
    for (let page = 0; page < 50; page++) { const rows = await repository.list(scope, 'calendar-directories', { afterSequence: cursor, limit: 200 }); const found = rows.find(row => row.data.accountId === accountId && row.data.externalId === calendarUrl && row.data.enabled !== false); if (found) return found.id; if (rows.length < 200) return null; cursor = rows.at(-1).sequence; }
    throw new HostedCalendarError('HOSTED_DIRECTORY_LIMIT', '日历目录过多，请稍后核对。');
  }
  // 首次建立空日历并登记到本人目录，不选择默认目标、不导入或复制真实安排。
  async function ensure(scope, input = {}, context = {}) {
    fields(input, []); scope = await actor(scope, context); const username = access.calendarUsername(scope), claimed = await claim(scope, username), calendarUrl = origin + `/dav/${username}/calendar/`;
    if (claimed.ready) { const accounts = await calendars.listAccounts(scope); if (!accounts.some(account => account.id === claimed.data.accountId)) throw new HostedCalendarError('HOSTED_ACCOUNT_DISCONNECTED', 'Navi对这个专属日历的连接已经断开，未自动恢复。'); return { created: true, connected: true, accountId: claimed.data.accountId, calendarId: claimed.data.calendarId || null, username, serverUrl: origin + '/dav/', calendarUrl }; }
    const generation = claimed.data.generation;
    try {
      const internal = await internalCredentials(scope, context, username, generation); await ensureCollection(scope, context, username, generation);
      await actor(scope, context); await assertClaim(scope, generation);
      const registered = await calendars.registerAccount(scope, { provider: 'caldav', name: 'Navi专属日历', timezone, credentials: { url: origin + '/dav/', username, password: internal.password } }, { requestId: 'navi-hosted-calendar-directory-v1' });
      const calendarId = await targetId(scope, registered.account.id, calendarUrl);
      if (!calendarId || !registered.calendars.some(calendar => calendar.id === calendarId && calendar.writable === true)) throw new HostedCalendarError('HOSTED_DIRECTORY_UNCONFIRMED', '专属日历已经准备，但尚未确认Navi的读写连接。');
      await save(scope, generation, data => ({ ...data, status: 'ready', accountId: registered.account.id, calendarId, internalCredentialId: internal.credentialId, readyAt: now(), leaseUntil: 0 }));
      return { created: true, connected: true, accountId: registered.account.id, calendarId, username, serverUrl: origin + '/dav/', calendarUrl };
    } catch (error) {
      try { await save(scope, generation, data => ({ ...data, status: 'failed', leaseUntil: 0, errorCode: /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'HOSTED_PREPARATION_FAILED' })); } catch { /* 旧代际失权时保留新代际的事实，不覆盖它。 */ }
      throw error;
    }
  }
  // 页面只展示本人连接信息和设备元数据，不回放已签发的密码或订阅令牌。
  async function view(scope, context = {}) {
    scope = await actor(scope, context); const state = await repository.read(scope, STATE, ID), username = access.calendarUsername(scope), accounts = await calendars.listAccounts(scope), credentials = await access.list(scope, context);
    const visible = (Array.isArray(credentials) ? credentials : credentials.credentials || credentials.items || []).filter(item => ['device', 'feed'].includes(item.kind)).map(item => ({ credentialId: item.credentialId, label: item.label, kind: item.kind, status: item.status, createdAt: item.createdAt }));
    return { available: true, created: state?.data.status === 'ready', connected: Boolean(state?.data.accountId && accounts.some(account => account.id === state.data.accountId)), username, serverUrl: origin + '/dav/', calendarUrl: origin + `/dav/${username}/calendar/`, credentials: visible, ...(state?.data.errorCode ? { message: '专属日历还需要核对，可以重试准备。' } : {}) };
  }
  // 新设备使用独立可撤销密码，服务器连接密码不会返回给页面。
  async function createDevice(scope, input, context = {}) { fields(input, ['label']); const name = label(input.label); scope = await actor(scope, context); const prepared = await ensure(scope, {}, context), issued = await access.issue(scope, { kind: 'device', label: name }, context); return { credential: { credentialId: issued.credentialId, label: issued.label, username: issued.username, password: issued.password, serverUrl: prepared.serverUrl, calendarUrl: prepared.calendarUrl } }; }
  // 订阅链接只具有读取权限，不能作为CalDAV修改凭据使用。
  async function createFeed(scope, input, context = {}) { fields(input, ['label']); const name = label(input.label); scope = await actor(scope, context); await ensure(scope, {}, context); const issued = await access.issue(scope, { kind: 'feed', label: name }, context); return { feed: { credentialId: issued.credentialId, label: issued.label, url: origin + '/feeds/' + issued.token + '.ics' } }; }
  // 撤销由访问层核验本人归属，普通用户不能撤销服务器内部连接。
  async function revoke(scope, input, context = {}) { fields(input, ['credentialId']); scope = await actor(scope, context); return access.revoke(scope, input, context); }
  // 非预期错误只返回固定说明，保留已知业务分类供门户展示。
  async function safe(method, args) { try { return await method(...args); } catch (error) { if (error instanceof HostedCalendarError) throw error; const known = error instanceof HostedAccessError || error instanceof HostedBackendError || error instanceof ConnectorError; const code = known && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'HOSTED_OPERATION_UNAVAILABLE'; throw new HostedCalendarError(code, '专属日历操作暂时没有完成，请稍后核对。'); } }
  return Object.fromEntries(Object.entries({ ensure, view, list: view, createDevice, createFeed, revoke }).map(([name, method]) => [name, (...args) => safe(method, args)]));
}
