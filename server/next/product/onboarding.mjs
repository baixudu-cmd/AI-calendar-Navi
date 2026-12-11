// 微信优先的产品接入状态与本人开关；复用可信身份和日历目录，不直接操作日历或提醒。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { normalizeScope } from '../persistence/shared.mjs';

import {assertPersonalOpenInTransaction} from './personal-contracts.mjs';
const ACCOUNTS = 'product_account', CONNECTIONS = 'product_calendar_connections';
const PROVIDERS = Object.freeze(['feishu', 'icloud']);
const PROVIDER_TYPES = Object.freeze({ feishu: 'feishu', icloud: 'caldav' });

// 公开错误不携带日历授权、连接器正文或身份服务堆栈。
export class OnboardingError extends Error {
  constructor(code, message) { super(message); this.name = 'OnboardingError'; this.code = code; }
}
// 接口只接收本流程的字段，账户凭据不能混入状态查询或微信参数。
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw new OnboardingError('INVALID_INPUT', '接入请求参数无效。');
}
// 会话编号只是定位信息，不能单独兑换账户授权。
function sessionId(value) {
  if (typeof value !== 'string' || !/^connect_[a-f0-9-]{36}$/.test(value)) throw new OnboardingError('INVALID_CONNECTION', '连接会话不存在或已失效。');
  return value;
}
// 摘要使用定长比较，原始一次性凭据不会落入业务仓库。
function proofHash(value) { return createHash('sha256').update(value).digest('hex'); }
// 只接受本服务签发的随机凭据，不把任意对象转换成字符串。
function proofMatches(value, expected) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value) || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(proofHash(value), 'hex'), Buffer.from(expected, 'hex'));
}
// 会话的公开投影始终排除摘要、归属和上游凭据。
function connectionView(row, now) {
  const data = row.data, expired = ['pending', 'claimed'].includes(data.status) && data.expiresAt <= now;
  return { sessionId: row.id, provider: data.provider, status: expired ? 'expired' : data.status, expiresAt: data.expiresAt, ...(data.accountId ? { accountId: data.accountId } : {}) };
}

// 宿主必须核对每次调用的可信scope；这些方法不能直接注册为模型工具。
export function createOnboardingService({ repository, calendars, authorize, modelAccess, readWechatBindings, deliverConnection, unbindWechat: unbindPort, now = Date.now, connectionTtlMs = 600000, maxPending = 3 } = {}) {
  if (!repository?.read || !repository?.list || !repository?.transaction || !calendars?.listAccounts || !calendars?.listCalendars || !calendars?.getDefaultTarget || typeof authorize !== 'function' || typeof modelAccess !== 'function' || typeof now !== 'function' || !Number.isSafeInteger(connectionTtlMs) || connectionTtlMs < 60000 || connectionTtlMs > 1800000 || !Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 10 || [readWechatBindings, deliverConnection, unbindPort].some(port => port !== undefined && typeof port !== 'function')) throw new OnboardingError('INVALID_CONFIGURATION', '产品接入服务配置无效。');
  // 时钟始终来自宿主，不能由请求正文延长会话期限。
  function time() { const value = now(); if (!Number.isSafeInteger(value) || value < 0) throw new OnboardingError('INVALID_CLOCK', '接入服务时钟无效。'); return value; }
  // 所有查询与变更先校验本人资格，失败时不读取其他人的状态。
  async function actor(scope, context) {
    const owned = normalizeScope(scope);
    try { if (await authorize(owned, context) === false) throw Error('denied'); }
    catch { throw new OnboardingError('ONBOARDING_UNAUTHORIZED', '请先核对当前微信或登录身份。'); }
    return owned;
  }
  // 账户状态独立保存，不删除日历、历史或提醒记录。
  async function accountState(scope) { return repository.transaction(scope,async tx=>{await assertPersonalOpenInTransaction(tx);return (await tx.get(ACCOUNTS,'self'))?.data.status||'active';}); }
  // 当前微信报文已经经过宿主验签时可确认当前绑定；完整列表由身份服务宿主提供。
  async function bindings(scope, context) {
    const rows = readWechatBindings ? await readWechatBindings(scope, context) : context?.authorization?.kind === 'wechat' ? [{ bindingId: context.authorization.id, status: 'active' }] : [];
    if (!Array.isArray(rows) || rows.length > 200 || rows.some(row => !row || typeof row.bindingId !== 'string' || !/^[a-f0-9]{64}$/.test(row.bindingId) || row.status !== undefined && !['active', 'revoked'].includes(row.status))) throw new OnboardingError('BINDING_STATUS_UNAVAILABLE', '微信绑定状态暂时无法读取。');
    return rows.filter(row => row.status !== 'revoked');
  }
  // 连接记录必须分页读完，容量不足时失败，不能假装没有其他有效连接。
  async function connectionRows(tx) {
    const rows = []; let afterSequence = 0;
    for (let page = 0; page < 50; page++) { const batch = await tx.list(CONNECTIONS, { afterSequence, limit: 200 }); rows.push(...batch); if (batch.length < 200) return rows; afterSequence = batch.at(-1).sequence; }
    throw new OnboardingError('CONNECTION_HISTORY_LIMIT', '连接记录需要先归档，请稍后再试。');
  }
  // 状态只描述实际可用步骤，不把已保存目录等同于刚刚探测过上游授权。
  async function status(scope, context = {}) {
    const owned = await actor(scope, context), activeBindings = await bindings(owned, context), state = await accountState(owned);
    const [accounts, directories, defaultTarget, access] = await Promise.all([calendars.listAccounts(owned), calendars.listCalendars(owned), calendars.getDefaultTarget(owned), modelAccess(owned)]);
    if (!Array.isArray(accounts) || !Array.isArray(directories) || !access || typeof access.assigned !== 'boolean') throw new OnboardingError('STATUS_UNAVAILABLE', '接入状态暂时无法读取。');
    const supported = accounts.filter(item => ['feishu', 'caldav'].includes(item.provider)), target = defaultTarget && directories.find(item => item.id === defaultTarget.calendarId && item.writable === true);
    const checks = { wechatBound: activeBindings.length > 0, calendarConnected: supported.length > 0, defaultCalendarSelected: Boolean(target && supported.some(item => item.id === target.accountId)), modelAssigned: access.assigned, accountActive: state === 'active' };
    const nextSteps = Object.entries(checks).filter(([, passed]) => !passed).map(([key]) => ({ wechatBound: 'bind_wechat', calendarConnected: 'connect_calendar', defaultCalendarSelected: 'select_default_calendar', modelAssigned: 'assign_model_access', accountActive: 'resume_account' })[key]);
    return { ready: Object.values(checks).every(Boolean), checks, lifecycle: state, calendarProviders: [...new Set(supported.map(item => item.provider))], ...(target ? { defaultCalendar: { id: target.id, name: target.name, provider: target.provider } } : {}), nextSteps, calendarAuthorization: 'not_probed' };
  }
  // 暂停后仍可查看状态、恢复或解绑，但新的日历连接和业务执行需要先恢复。
  async function assertActive(scope, context = {}) { const owned = await actor(scope, context); if (await accountState(owned) !== 'active') throw new OnboardingError('ACCOUNT_PAUSED', 'Navi 已暂停，请先恢复使用。'); return { active: true }; }
  // 一次性proof只交给私有宿主，不在微信返回可转发的账户授权凭据。
  async function beginCalendarConnection(scope, input, context = {}) {
    fields(input, ['provider']); if (!PROVIDERS.includes(input.provider)) throw new OnboardingError('UNSUPPORTED_PROVIDER', '当前先支持飞书和苹果日历。');
    const owned = await actor(scope, context); if (!deliverConnection) throw new OnboardingError('CONNECTION_HANDOFF_UNAVAILABLE', '日历授权入口尚未接通。');
    const at = time(), id = 'connect_' + randomUUID(), proof = randomBytes(32).toString('base64url'), expiresAt = at + connectionTtlMs;
    await repository.transaction(owned, async tx => {
      if ((await tx.get(ACCOUNTS, 'self'))?.data.status === 'paused') throw new OnboardingError('ACCOUNT_PAUSED', 'Navi 已暂停，请先恢复使用。');
      const pending = (await connectionRows(tx)).filter(row => ['pending', 'claimed'].includes(row.data.status) && row.data.expiresAt > at);
      if (pending.length >= maxPending) throw new OnboardingError('TOO_MANY_CONNECTIONS', '请先完成或取消正在进行的日历连接。');
      await tx.put(CONNECTIONS, id, { provider: input.provider, status: 'pending', proofHash: proofHash(proof), createdAt: at, expiresAt }, { expectedRevision: 0 });
    });
    try { await deliverConnection({ scope: owned, sessionId: id, provider: input.provider, proof, expiresAt }); }
    catch { await repository.transaction(owned, async tx => { const row = await tx.get(CONNECTIONS, id); if (row?.data.status === 'pending') await tx.put(CONNECTIONS, id, { ...row.data, status: 'revoked', revokedAt: time() }, { expectedRevision: row.revision }); }); throw new OnboardingError('CONNECTION_HANDOFF_FAILED', '未能打开日历授权入口，请稍后重试。'); }
    return { sessionId: id, provider: input.provider, status: 'pending', expiresAt, handoff: 'private_host' };
  }
  // 微信只查询连接进度，不接收或显示日历密码和OAuth令牌。
  async function connectionStatus(scope, input, context = {}) { fields(input, ['sessionId']); const owned = await actor(scope, context), row = await repository.read(owned, CONNECTIONS, sessionId(input.sessionId)); if (!row) throw new OnboardingError('INVALID_CONNECTION', '连接会话不存在或已失效。'); return connectionView(row, time()); }
  // 撤销连接凭据不会删除已经登记的日历，开始过的授权需通过目录另行核对。
  async function revokeCalendarConnection(scope, input, context = {}) {
    fields(input, ['sessionId']); const owned = await actor(scope, context), id = sessionId(input.sessionId);
    return repository.transaction(owned, async tx => { await assertPersonalOpenInTransaction(tx); const row = await tx.get(CONNECTIONS, id); if (!row) throw new OnboardingError('INVALID_CONNECTION', '连接会话不存在或已失效。'); if (row.data.status === 'completed') throw new OnboardingError('CONNECTION_ALREADY_COMPLETED', '日历已经连接，请从账户设置中断开。'); if (row.data.status !== 'revoked') await tx.put(CONNECTIONS, id, { ...row.data, status: 'revoked', revokedAt: time() }, { expectedRevision: row.revision }); return { sessionId: id, status: 'revoked', calendarDisconnected: false }; });
  }
  // 仅官方授权回调的宿主消费凭据；并发回调只有一个可以继续交换或登记账户。
  async function claimCalendarConnection(scope, input, context = {}) {
    fields(input, ['sessionId', 'proof']); const owned = await actor(scope, context), id = sessionId(input.sessionId), at = time();
    return repository.transaction(owned, async tx => { await assertPersonalOpenInTransaction(tx); const row = await tx.get(CONNECTIONS, id); if (!row || row.data.status !== 'pending' || row.data.expiresAt <= at || !proofMatches(input.proof, row.data.proofHash)) throw new OnboardingError('CONNECTION_NOT_CLAIMABLE', '日历连接已过期、撤销或使用，请重新发起。'); if ((await tx.get(ACCOUNTS, 'self'))?.data.status === 'paused') throw new OnboardingError('ACCOUNT_PAUSED', 'Navi 已暂停，请先恢复使用。'); await tx.put(CONNECTIONS, id, { ...row.data, status: 'claimed', claimedAt: at }, { expectedRevision: row.revision }); return { sessionId: id, provider: row.data.provider, expiresAt: row.data.expiresAt }; });
  }
  // 完成只接受本人的已登记账户，重启重复确认相同结果时不重复连接。
  async function completeCalendarConnection(scope, input, context = {}) {
    fields(input, ['sessionId', 'accountId']); const owned = await actor(scope, context), id = sessionId(input.sessionId);
    if (typeof input.accountId !== 'string' || !/^acct_[a-f0-9-]{36}$/.test(input.accountId)) throw new OnboardingError('INVALID_ACCOUNT', '需要当前用户已登记的日历账户。');
    const accounts = await calendars.listAccounts(owned), account = accounts.find(item => item.id === input.accountId);
    if (!account) throw new OnboardingError('INVALID_ACCOUNT', '没有找到当前用户的日历账户。');
    return repository.transaction(owned, async tx => { await assertPersonalOpenInTransaction(tx); const row = await tx.get(CONNECTIONS, id); if (!row || account.provider !== PROVIDER_TYPES[row.data.provider]) throw new OnboardingError('INVALID_ACCOUNT', '连接结果与日历类型不符。'); if (row.data.status === 'completed' && row.data.accountId === account.id) return connectionView(row, time()); if (row.data.status !== 'claimed' || row.data.expiresAt <= time()) throw new OnboardingError('CONNECTION_NOT_COMPLETABLE', '连接会话已失效，请核对账户列表，不要重复连接。'); const saved = await tx.put(CONNECTIONS, id, { ...row.data, status: 'completed', accountId: account.id, completedAt: time() }, { expectedRevision: row.revision }); return connectionView(saved, time()); });
  }
  // 本人开关只改变产品资格，历史、日历和待发提醒保持原记录。
  async function lifecycle(scope, status, context) { const owned = await actor(scope, context); await repository.transaction(owned, async tx => { await assertPersonalOpenInTransaction(tx); const row = await tx.get(ACCOUNTS, 'self'); if (row?.data.status !== status) await tx.put(ACCOUNTS, 'self', { status, changedAt: time() }, { expectedRevision: row?.revision || 0 }); }); return { lifecycle: status, historyPreserved: true, reminderRecordsPreserved: true }; }
  // 解绑需要宿主真实撤销当前绑定，本模块不会用一个本地布尔值伪造解绑成功。
  async function unbindWechat(scope, input, context = {}) {
    fields(input, ['bindingId']); const owned = await actor(scope, context); if (!unbindPort) throw new OnboardingError('WECHAT_UNBIND_UNAVAILABLE', '微信解绑入口尚未接通。');
    const active = await bindings(owned, context); if (typeof input.bindingId !== 'string' || !active.some(item => item.bindingId === input.bindingId)) throw new OnboardingError('BINDING_NOT_FOUND', '没有找到当前用户的有效微信绑定。');
    const result = await unbindPort(owned, { bindingId: input.bindingId }, context); if (result?.unbound !== true) throw new OnboardingError('WECHAT_UNBIND_UNCONFIRMED', '微信解绑结果还需核对。');
    return { unbound: true, historyPreserved: true, reminderRecordsPreserved: true };
  }
  // 未预期异常一律转换成公开分类，不传播授权回调或上游服务里的秘密。
  const methods = { status, assertActive, beginCalendarConnection, connectionStatus, revokeCalendarConnection, claimCalendarConnection, completeCalendarConnection, pause: (scope, context = {}) => lifecycle(scope, 'paused', context), resume: (scope, context = {}) => lifecycle(scope, 'active', context), unbindWechat };
  return Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, async (...args) => { try { return await method(...args); } catch (error) { if (error instanceof OnboardingError) throw error; throw new OnboardingError('ONBOARDING_UNAVAILABLE', '接入操作暂时未完成，请稍后核对。'); } }]));
}
