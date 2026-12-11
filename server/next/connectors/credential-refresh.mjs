// 个人OAuth续期通过持久租约跨进程协调，凭据始终只经过私有端口，不进入租约或错误正文。
import { randomUUID } from 'node:crypto';
import { normalizeScope } from '../persistence/shared.mjs';

const COLLECTION = 'calendar_credential_refresh';
const ACTIVE_STATES = ['claimed', 'refreshing', 'saving'];

export class CredentialRefreshError extends Error {
  // 公开错误只保留固定分类，不传递供应商响应、token或堆栈正文。
  constructor(code, message) { super(message); this.name = 'CredentialRefreshError'; this.code = code; }
}
// 私有输入仍采用闭合字段，防止把调用端口或可信范围混入公开请求。
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw new CredentialRefreshError('INVALID_REFRESH_INPUT', '日历续期参数无效。');
}
// 日历账户使用内部稳定编号，不能通过供应商地址选择仓库对象。
function accountValue(value) { if (typeof value !== 'string' || !/^acct_[a-f0-9-]{36}$/.test(value)) throw new CredentialRefreshError('INVALID_REFRESH_ACCOUNT', '需要本人已登记的日历账户。'); return value; }
// 凭据只在当前调用的内存里核验，不计算或保存token摘要。
function credentialValue(value, { completed = false, now = 0 } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.refreshToken !== 'string' || !value.refreshToken || value.refreshToken.length > 32768 || completed && (typeof value.accessToken !== 'string' || !value.accessToken || value.accessToken.length > 32768 || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= now)) throw new CredentialRefreshError('CREDENTIALS_UNAVAILABLE', '日历授权需要重新连接。');
  return value;
}
// 私有版本比较只判断调用者拿到的凭据是否已经落后，不把这些值写入持久记录。
function changed(left, right) { return ['accessToken', 'refreshToken', 'expiresAt'].some(key => left?.[key] !== right?.[key]); }
// 从仓库读到的新令牌仍需有足够有效时间，不能因为字段不同就使用已过期版本。
function rotatedFresh(current, previous, now) { return changed(current, previous) && typeof current.accessToken === 'string' && current.accessToken && Number.isSafeInteger(current.expiresAt) && current.expiresAt > now + 60000; }
// 无法证明旧请求没有发出时，不能重新使用可能已经被消费的refresh_token。
function uncertain() { return new CredentialRefreshError('CREDENTIAL_REFRESH_UNCERTAIN', '上次日历续期的结果需要核对，请重新连接日历。'); }
// 缺少阶段或期限的坏记录不能被当作空租约，避免重复消费已经提交过的凭据。
function validLease(value) {
  return value && typeof value.generation === 'string' && value.generation.length > 0 && value.generation.length <= 100 && ['claimed', 'refreshing', 'saving', 'ready', 'failed', 'uncertain'].includes(value.state) && typeof value.attempted === 'boolean' && Number.isSafeInteger(value.leaseUntil) && value.leaseUntil >= 0 && Object.keys(value).every(key => ['generation', 'state', 'attempted', 'startedAt', 'updatedAt', 'leaseUntil', 'errorCode', 'completedAt', 'adoptedFromVault'].includes(key));
}

// 网络调用不占用仓库事务；save必须在加密存储最终提交前执行assertCurrent栅栏。
export function createCredentialRefreshCoordinator({ repository, clock = Date.now, leaseMs = 30000, waitMs = 35000, sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)) } = {}) {
  if (!repository?.read || !repository?.transaction || typeof clock !== 'function' || typeof sleep !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 120000 || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 120000) throw new CredentialRefreshError('INVALID_REFRESH_CONFIGURATION', '日历续期协调器配置无效。');
  // 注入时钟需要返回有效毫秒数，超时不由调用者的消息时间决定。
  function time() { const value = clock(); if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - 120000) throw new CredentialRefreshError('INVALID_REFRESH_CLOCK', '日历续期时钟无效。'); return value; }
  // 租约只保存短状态和随机代际，后续进程无法从记录取得授权凭据。
  async function lease(scope, accountId, generation) {
    return repository.transaction(scope, async tx => {
      const row = await tx.get(COLLECTION, accountId), at = time(), data = row?.data;
      if (data && !validLease(data)) return { blocked: true };
      if (data && ['uncertain', 'failed'].includes(data.state) && data.attempted) return { blocked: true };
      if (data && ACTIVE_STATES.includes(data.state)) {
        if (data.leaseUntil > at) return { waiting: true };
        if (data.state !== 'claimed') {
          await tx.put(COLLECTION, accountId, { ...data, state: 'uncertain', leaseUntil: 0, errorCode: 'REFRESH_HOLDER_EXPIRED', updatedAt: at }, { expectedRevision: row.revision });
          return { blocked: true };
        }
      }
      await tx.put(COLLECTION, accountId, { generation, state: 'claimed', attempted: false, startedAt: at, updatedAt: at, leaseUntil: at + leaseMs }, { expectedRevision: row?.revision || 0 });
      return { acquired: true };
    });
  }
  // 每次状态转换与外部保存前都核对代际，旧holder不能在失权后继续提交。
  async function assertCurrent(scope, accountId, generation, allowed = ACTIVE_STATES) {
    return repository.transaction(scope, async tx => {
      const row = await tx.get(COLLECTION, accountId);
      if (!row || !validLease(row.data) || row.data.generation !== generation || !allowed.includes(row.data.state) || row.data.leaseUntil <= time()) throw new CredentialRefreshError('REFRESH_LEASE_LOST', '日历续期资格已变化，请重新核对授权。');
      return row.data;
    });
  }
  // 标记进入下一阶段时仍受同一租约约束，刷新标记之前不允许访问供应商。
  async function transition(scope, accountId, generation, state) {
    return repository.transaction(scope, async tx => {
      const row = await tx.get(COLLECTION, accountId), at = time();
      if (!row || !validLease(row.data) || row.data.generation !== generation || !ACTIVE_STATES.includes(row.data.state) || row.data.leaseUntil <= at) throw new CredentialRefreshError('REFRESH_LEASE_LOST', '日历续期资格已变化，请重新核对授权。');
      await tx.put(COLLECTION, accountId, { ...row.data, state, attempted: state === 'refreshing' || state === 'saving' || row.data.attempted, updatedAt: at }, { expectedRevision: row.revision });
    });
  }
  // 失败不覆盖其他代际，已开始的请求始终保留未知或明确失败事实。
  async function fail(scope, accountId, generation, { attempted, definitive = false, code }) {
    try {
      await repository.transaction(scope, async tx => {
        const row = await tx.get(COLLECTION, accountId);
        if (!row || !validLease(row.data) || row.data.generation !== generation || row.data.state === 'ready') return;
        await tx.put(COLLECTION, accountId, { ...row.data, state: attempted && !definitive ? 'uncertain' : 'failed', attempted, errorCode: code, leaseUntil: 0, updatedAt: time() }, { expectedRevision: row.revision });
      });
    } catch { /* 持久化失败时旧inflight仍会在到期后阻止重复续期。 */ }
  }
  // 存储已出现新凭据时，过期或未知旧租约可以结束；有效holder仍由自己完成回执。
  async function adopted(scope, accountId) {
    await repository.transaction(scope, async tx => {
      const row = await tx.get(COLLECTION, accountId), at = time();
      if (!row || row.data.state === 'ready' || ACTIVE_STATES.includes(row.data.state) && row.data.leaseUntil > at) return;
      await tx.put(COLLECTION, accountId, { generation: randomUUID(), state: 'ready', attempted: false, leaseUntil: 0, updatedAt: at, adoptedFromVault: true }, { expectedRevision: row.revision });
    });
  }
  // 返回新凭据之前需要先保存成功和同代际回执，不能用未落盘token继续业务。
  async function complete(scope, accountId, generation) {
    await repository.transaction(scope, async tx => {
      const row = await tx.get(COLLECTION, accountId), at = time();
      if (!row || !validLease(row.data) || row.data.generation !== generation || !ACTIVE_STATES.includes(row.data.state) || row.data.leaseUntil <= at) throw new CredentialRefreshError('REFRESH_LEASE_LOST', '日历续期资格已变化，请重新核对授权。');
      await tx.put(COLLECTION, accountId, { ...row.data, state: 'ready', leaseUntil: 0, completedAt: at, updatedAt: at }, { expectedRevision: row.revision });
    });
  }
  // 一个holder只提交一次供应商请求，失权或保存失败均不能自动再发请求。
  async function owned(scope, accountId, generation, input) {
    let attempted = false, phase = 'loading';
    try {
      const current = credentialValue(await input.load());
      await assertCurrent(scope, accountId, generation);
      if (rotatedFresh(current, input.credentials, time())) { await complete(scope, accountId, generation); return current; }
      await transition(scope, accountId, generation, 'refreshing'); attempted = true; phase = 'refreshing';
      const next = credentialValue(await input.refresh(current), { completed: true, now: time() });
      await transition(scope, accountId, generation, 'saving'); phase = 'saving';
      let fenced = false;
      const saved = await input.save(next, { assertCurrent: async () => { await assertCurrent(scope, accountId, generation, ['saving']); fenced = true; return true; } });
      if (saved === false) throw new CredentialRefreshError('REFRESH_SAVE_UNCONFIRMED', '日历授权尚未保存完成，请重新连接。');
      if (!fenced) throw new CredentialRefreshError('REFRESH_SAVE_FENCE_REQUIRED', '日历授权尚未完成受控保存，请重新连接。');
      await complete(scope, accountId, generation); return next;
    } catch (error) {
      const definitive = phase === 'refreshing' && error?.definitive === true;
      const code = !attempted ? 'REFRESH_SOURCE_UNAVAILABLE' : definitive ? 'REFRESH_PROVIDER_DENIED' : phase === 'saving' ? 'REFRESH_SAVE_UNCONFIRMED' : 'REFRESH_RESULT_UNCONFIRMED';
      await fail(scope, accountId, generation, { attempted, definitive, code });
      if (error instanceof CredentialRefreshError && ['REFRESH_LEASE_LOST', 'REFRESH_SAVE_FENCE_REQUIRED'].includes(error.code)) throw error;
      if (attempted && !definitive) throw uncertain();
      throw new CredentialRefreshError(definitive ? 'CREDENTIAL_REFRESH_DENIED' : 'CREDENTIALS_UNAVAILABLE', definitive ? '日历授权已失效，请重新连接。' : '暂时无法读取当前日历授权。');
    }
  }
  // 等待只回读新凭据或租约，不自动重试供应商请求；总等待预算与租约时钟分别计算。
  async function coordinate(scope, accountId, input) {
    fields(scope, ['tenantId', 'userId']); scope = normalizeScope(scope); accountId = accountValue(accountId);
    fields(input, ['credentials', 'load', 'save', 'refresh']);
    if (!input.credentials || typeof input.credentials !== 'object' || Array.isArray(input.credentials) || ['load', 'save', 'refresh'].some(name => typeof input[name] !== 'function')) throw new CredentialRefreshError('INVALID_REFRESH_INPUT', '日历续期需要私有读取、保存和续期端口。');
    let waited = 0;
    for (;;) {
      let current;
      try { current = credentialValue(await input.load()); }
      catch { throw new CredentialRefreshError('CREDENTIALS_UNAVAILABLE', '暂时无法读取当前日历授权。'); }
      if (rotatedFresh(current, input.credentials, time())) { await adopted(scope, accountId); return current; }
      const generation = randomUUID(), result = await lease(scope, accountId, generation);
      if (result.blocked) throw uncertain();
      if (result.acquired) return owned(scope, accountId, generation, input);
      if (waited >= waitMs) throw new CredentialRefreshError('CREDENTIAL_REFRESH_BUSY', '日历正在续期，请稍后再试。');
      const delay = Math.min(250, waitMs - waited); await sleep(delay); waited += delay;
    }
  }
  // 仓库、等待器或其他端口的意外异常也不能原样输出。
  return { coordinate: async (...args) => { try { return await coordinate(...args); } catch (error) { if (error instanceof CredentialRefreshError) throw error; throw new CredentialRefreshError('CREDENTIAL_COORDINATION_UNAVAILABLE', '日历续期状态暂时无法核对。'); } } };
}
