// 专属日历的设备密码与只读订阅凭据按本人隔离；原始秘密只在签发时返回，仓库只存摘要。
import {assertPersonalOpenInTransaction} from '../product/personal-contracts.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { normalizeScope } from '../persistence/shared.mjs';

const MANAGEMENT = Object.freeze({ tenantId: 'hosted-calendar-management', userId: 'hosted-calendar-access' });
const CREDENTIALS = 'hosted_calendar_credentials', OWNERS = 'hosted_calendar_owners', REQUESTS = 'hosted_calendar_requests';

export class HostedAccessError extends Error {
  // 固定错误分类不会包含密码、订阅链接或数据库正文。
  constructor(code, message, status = 400) { super(message); this.name = 'HostedAccessError'; this.code = code; this.status = status; }
}
// 摘要用于管理仓库定位，不保存原始秘密或用户姓名。
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
// 用户名只从可信个人范围生成，日历路径不暴露组织与个人编号。
export function calendarUsername(scope) { const owned = normalizeScope(scope); return 'navi_' + hash(JSON.stringify(['navi-calendar-owner-v1', owned.tenantId, owned.userId])); }
// 账户索引与凭据保存在同一管理范围，可一次事务提交或撤销。
function ownerId(scope) { return 'owner_' + hash(JSON.stringify([scope.tenantId, scope.userId])); }
// 请求只能携带当前动作支持的普通字段。
function fields(value, allowed) { if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw new HostedAccessError('INVALID_HOSTED_ACCESS_INPUT', '日历访问设置无效。'); }
// 设备名称仅用于本人识别，不接受控制字符或长正文。
function label(value) { if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\x00-\x1f\x7f]/.test(value)) throw new HostedAccessError('INVALID_HOSTED_ACCESS_LABEL', '请填写简短的设备或订阅名称。'); return value.trim(); }
// 所有密码均由宿主生成256位随机值，不支持弱口令或账户主密码。
function secret(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw denied(); return value; }
// 身份失败对不存在、撤销、错误密码和停用成员返回同一分类。
function denied() { return new HostedAccessError('HOSTED_UNAUTHORIZED', '日历账户未通过核验。', 401); }
// 本人列表只包含管理设备所需字段，不返回摘要与内部索引。
function publicCredential(data) { return { credentialId: data.credentialId, username: data.username, kind: data.kind, label: data.label, status: data.status, createdAt: data.createdAt, ...(data.revokedAt !== undefined ? { revokedAt: data.revokedAt } : {}) }; }

// 管理入口接收宿主已经核对的scope，原生客户端只用专属密码换取自己的日历范围。
export function createHostedAccess({ repository, authorize, clock = Date.now } = {}) {
  if (!repository?.read || !repository?.transaction || typeof authorize !== 'function' || typeof clock !== 'function') throw new HostedAccessError('INVALID_HOSTED_ACCESS_CONFIG', '专属日历访问服务尚未配置。');
  // 原生账户持续检查成员状态，不绑定已经退出的某次微信或浏览器会话。
  async function actor(scope, context = {}) { const owned = normalizeScope(scope); try { if (await authorize(owned, context) === false) throw denied(); } catch { throw denied(); } await repository.transaction(owned,assertPersonalOpenInTransaction);return owned; }
  // 时钟不接受请求正文传入的时间。
  function now() { const value = clock(); if (!Number.isSafeInteger(value) || value < 0) throw new HostedAccessError('INVALID_HOSTED_ACCESS_CLOCK', '日历访问服务时钟无效。'); return value; }
  // 同一事务同时发布本人索引与可验证摘要，不留下已生效却无法撤销的半条凭据。
  async function create(scope, kind, name, raw, requestId) {
    const username = calendarUsername(scope), digest = hash(secret(raw)), lookup = 'secret_' + digest, at = now();
    return repository.transaction(MANAGEMENT, async tx => {
      const requestKey = requestId ? 'request_' + hash(JSON.stringify([scope, requestId])) : null;
      if (requestKey) {
        const previous = await tx.get(REQUESTS, requestKey);
        if (previous) {
          if (previous.data.lookup !== lookup) throw new HostedAccessError('HOSTED_INTERNAL_REQUEST_CONFLICT', '内部日历连接需要先核对原请求。');
          const existing = await tx.get(CREDENTIALS, lookup);
          if (!existing || existing.data.kind !== 'internal' || existing.data.username !== username || existing.data.status !== 'active') throw new HostedAccessError('HOSTED_INTERNAL_REVOKED', '内部日历连接已失效，不能恢复旧密码。');
          return publicCredential(existing.data);
        }
      }
      const owner = await tx.get(OWNERS, ownerId(scope)), items = owner?.data.items || [];
      if (!Array.isArray(items) || items.length >= 200) throw new HostedAccessError('HOSTED_ACCESS_LIMIT', '设备或订阅数量过多，请先撤销不再使用的连接。');
      const data = { credentialId: 'hc_' + randomUUID(), scope, username, kind, label: name, status: 'active', secretDigest: digest, createdAt: at };
      await tx.put(CREDENTIALS, lookup, data, { expectedRevision: 0 });
      await tx.put(OWNERS, ownerId(scope), { items: [...items, { lookup, ...publicCredential(data) }] }, { expectedRevision: owner?.revision || 0 });
      if (requestKey) await tx.put(REQUESTS, requestKey, { lookup }, { expectedRevision: 0 });
      return publicCredential(data);
    });
  }
  // 新设备和订阅使用不同凭据类别，订阅秘密无法用于可编辑的Basic认证。
  async function issue(scope, input, context = {}) { fields(input, ['kind', 'label']); if (!['device', 'feed', 'internal'].includes(input.kind)) throw new HostedAccessError('INVALID_HOSTED_ACCESS_KIND', '请选择设备密码或只读订阅。'); const owned = await actor(scope, context), raw = randomBytes(32).toString('base64url'), issued = await create(owned, input.kind, label(input.label), raw); return { ...issued, ...(input.kind === 'feed' ? { token: raw } : { password: raw }) }; }
  // 宿主先把内部密码写入加密vault，再按稳定请求登记摘要，重启不会生成重复内部授权。
  async function registerInternal(scope, input, context = {}) { fields(input, ['requestId', 'password', 'label']); if (typeof input.requestId !== 'string' || !input.requestId || input.requestId.length > 200 || /[\x00-\x1f\x7f]/.test(input.requestId)) throw new HostedAccessError('INVALID_HOSTED_INTERNAL_REQUEST', '内部日历连接请求无效。'); const owned = await actor(scope, context); return create(owned, 'internal', label(input.label), input.password, input.requestId); }
  // 列表不暴露内部服务密码，也不会把其他人的凭据并入当前目录。
  async function list(scope, context = {}) { const owned = await actor(scope, context), row = await repository.read(MANAGEMENT, OWNERS, ownerId(owned)); return { username: calendarUsername(owned), credentials: (row?.data.items || []).filter(item => item.kind !== 'internal').map(publicCredential) }; }
  // 精确撤销一份设备或订阅凭据，其他设备和日历内容保持原样。
  async function revoke(scope, input, context = {}) {
    fields(input, ['credentialId']); if (typeof input.credentialId !== 'string' || !/^hc_[a-f0-9-]{36}$/.test(input.credentialId)) throw new HostedAccessError('HOSTED_CREDENTIAL_NOT_FOUND', '没有找到这份日历连接。', 404);
    const owned = await actor(scope, context);
    return repository.transaction(MANAGEMENT, async tx => {
      const owner = await tx.get(OWNERS, ownerId(owned)), entry = owner?.data.items?.find(item => item.credentialId === input.credentialId);
      if (!entry) throw new HostedAccessError('HOSTED_CREDENTIAL_NOT_FOUND', '没有找到这份日历连接。', 404);
      if (entry.kind === 'internal') throw new HostedAccessError('HOSTED_INTERNAL_PROTECTED', '内部日历连接不能作为设备密码撤销。', 403);
      const current = await tx.get(CREDENTIALS, entry.lookup);
      if (!current || current.data.username !== calendarUsername(owned)) throw new HostedAccessError('HOSTED_ACCESS_STATE_INVALID', '日历连接状态需要核对。', 503);
      if (current.data.status === 'active') {
        const revoked = { ...current.data, status: 'revoked', revokedAt: now() };
        await tx.put(CREDENTIALS, current.id, revoked, { expectedRevision: current.revision });
        await tx.put(OWNERS, owner.id, { items: owner.data.items.map(item => item.credentialId === input.credentialId ? { lookup: entry.lookup, ...publicCredential(revoked) } : item) }, { expectedRevision: owner.revision });
      }
      return { credentialId: input.credentialId, revoked: true };
    });
  }
  // 先核验随机秘密再复查成员与撤销状态，等待身份查询时发生的撤销也会生效。
  async function authenticate(raw, kinds, username) {
    const value = secret(raw), digest = hash(value), lookup = 'secret_' + digest, row = await repository.read(MANAGEMENT, CREDENTIALS, lookup);
    if (!row || row.data.status !== 'active' || !kinds.includes(row.data.kind) || !/^[a-f0-9]{64}$/.test(row.data.secretDigest || '') || !timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(row.data.secretDigest, 'hex'))) throw denied();
    const scope = await actor(row.data.scope), expected = calendarUsername(scope);
    if (row.data.username !== expected || username !== undefined && username !== expected) throw denied();
    const current = await repository.read(MANAGEMENT, CREDENTIALS, lookup);
    if (!current || current.revision !== row.revision || current.data.status !== 'active') throw denied();
    await repository.transaction(scope,assertPersonalOpenInTransaction);
    return { scope, username: expected, credentialId: row.data.credentialId };
  }
  // Basic必须是标准编码的专属用户名和密码，不接受多个身份或任意账户主密码。
  async function authenticateBasic(header) {
    if (typeof header !== 'string' || !/^Basic [A-Za-z0-9+/]+={0,2}$/i.test(header) || header.length > 512) throw denied();
    const encoded = header.slice(6); let decoded; try { decoded = new TextDecoder('utf8', { fatal: true }).decode(Buffer.from(encoded, 'base64')); } catch { throw denied(); }
    if (Buffer.from(decoded, 'utf8').toString('base64') !== encoded) throw denied();
    const match = /^(navi_[a-f0-9]{64}):([A-Za-z0-9_-]{43})$/.exec(decoded); if (!match) throw denied();
    return authenticate(match[2], ['device', 'internal'], match[1]);
  }
  return { calendarUsername, issue, registerInternal, list, revoke, authenticateBasic, authenticateFeed: raw => authenticate(raw, ['feed']) };
}
