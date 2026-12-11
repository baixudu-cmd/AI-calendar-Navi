// 微信签发的一次性链接兑换服务器会话，OAuth state与浏览器会话、个人身份一同绑定。
import { normalizeScope } from '../persistence/shared.mjs';
import { PortalError, randomToken, digest, token } from './contracts.mjs';

const MANAGEMENT = Object.freeze({ tenantId: 'portal-management', userId: 'calendar-portal' });
const TICKETS = 'portal_tickets', SESSIONS = 'portal_sessions', STATES = 'portal_oauth_states';

// 服务器凭据进入加密存储，公开的会话记录只保存摘要和归属。
export function createPortalSessions({ repository, secretStore, authorize, clock = Date.now, ticketMs = 300000, sessionMs = 1800000, stateMs = 300000 }) {
  for (const value of [ticketMs, sessionMs, stateMs]) if (!Number.isSafeInteger(value) || value < 1000 || value > 3600000) throw new PortalError('INVALID_PORTAL_CONFIG', '日历页面会话配置无效。');
  // 每次使用都核验原身份，微信解绑或成员停用会立即使网页失效。
  async function actor(scope, authorization) { const owned = normalizeScope(scope); let accepted; try { accepted = await authorize(owned, { authorization }); } catch { accepted = false; } if (accepted === false) throw new PortalError('PORTAL_SESSION_EXPIRED', '链接已失效，请回微信发“日历设置”。', 401); return owned; }
  // 一次性链接只由已经验签的微信或有效登录会话签发。
  async function issue(scope, context) {
    if (!context?.authorization) throw new PortalError('PORTAL_AUTH_REQUIRED', '请从微信打开日历设置。', 401);
    const owned = await actor(scope, context.authorization), raw = randomToken(), id = digest(raw), expiresAt = clock() + ticketMs;
    await repository.transaction(MANAGEMENT, tx => tx.put(TICKETS, id, { scope: owned, authorization: context.authorization, expiresAt, createdAt: clock(), used: false }, { expectedRevision: 0 }));
    return { ticket: raw, expiresAt };
  }
  // 兑换必须原子消费链接，两个浏览器不能同时取得两个有效会话。
  async function redeem(raw) {
    const id = digest(token(raw)), prior = await repository.read(MANAGEMENT, TICKETS, id);
    if (!prior || prior.data.used || prior.data.expiresAt <= clock()) throw new PortalError('PORTAL_SESSION_EXPIRED', '链接已过期，请回微信发“日历设置”。', 401);
    await actor(prior.data.scope, prior.data.authorization);
    const sessionToken = randomToken(), sessionId = digest(sessionToken), csrfToken = randomToken();
    await secretStore.set(prior.data.scope, 'portal-session:' + sessionId, { csrfToken });
    await repository.transaction(MANAGEMENT, async tx => {
      const current = await tx.get(TICKETS, id);
      if (!current || current.data.used || current.data.expiresAt <= clock()) throw new PortalError('PORTAL_SESSION_EXPIRED', '链接已经打开过，请回微信重新发“日历设置”。', 401);
      await tx.put(TICKETS, id, { ...current.data, used: true, usedAt: clock() }, { expectedRevision: current.revision });
      await tx.put(SESSIONS, sessionId, { scope: current.data.scope, authorization: current.data.authorization, createdAt: clock(), expiresAt: clock() + sessionMs, csrfHash: digest(csrfToken), revoked: false }, { expectedRevision: 0 });
    });
    return { sessionToken, csrfToken, session: { id: sessionId, ...prior.data, expiresAt: clock() + sessionMs } };
  }
  // CSRF只保护同源已登录动作，不能代替本人会话。
  async function authenticate(raw, csrf) {
    const id = digest(token(raw)), row = await repository.read(MANAGEMENT, SESSIONS, id);
    if (!row || row.data.revoked || row.data.expiresAt <= clock()) throw new PortalError('PORTAL_SESSION_EXPIRED', '页面已过期，请回微信发“日历设置”。', 401);
    await actor(row.data.scope, row.data.authorization);
    if (csrf !== undefined && digest(token(csrf)) !== row.data.csrfHash) throw new PortalError('PORTAL_CSRF_INVALID', '页面已经更新，请刷新后重试。', 403);
    return { id, ...row.data };
  }
  // 刷新页面从私有存储恢复CSRF，不依赖前端持久化身份。
  async function restore(raw) { const session = await authenticate(raw), secret = await secretStore.get(session.scope, 'portal-session:' + session.id); if (!secret?.csrfToken || digest(secret.csrfToken) !== session.csrfHash) throw new PortalError('PORTAL_SESSION_EXPIRED', '页面会话需要重新打开。', 401); return { session, csrfToken: secret.csrfToken }; }
  // 退出保留历史，只撤销当前浏览器会话。
  async function logout(raw, csrf) { const session = await authenticate(raw, csrf); await repository.transaction(MANAGEMENT, async tx => { const row = await tx.get(SESSIONS, session.id); await tx.put(SESSIONS, session.id, { ...row.data, revoked: true }, { expectedRevision: row.revision }); }); await secretStore.set(session.scope, 'portal-session:' + session.id, { retired: true }); }
  // 授权校验值和个人应用密钥只写入本人密库，普通会话记录仅保留入口类型。
  async function beginOAuth(session, connectionId, personalApp) {
    const state = randomToken(), id = digest(state), verifier = randomToken();
    await secretStore.set(session.scope, 'portal-oauth:' + id, { verifier, ...(personalApp ? { personalApp } : {}) });
    await repository.transaction(MANAGEMENT, tx => tx.put(STATES, id, { sessionId: session.id, scope: session.scope, connectionId, ...(personalApp ? { personal: true } : {}), expiresAt: clock() + stateMs, used: false }, { expectedRevision: 0 }));
    return { state, codeChallenge: Buffer.from(digest(verifier), 'hex').toString('base64url') };
  }
  // 回调核对原浏览器和授权入口后才消费状态，错投的回调不会占用正确入口。
  async function claimOAuth(rawSession, rawState, personal = false) {
    const session = await authenticate(rawSession), id = digest(token(rawState));
    const claimed = await repository.transaction(MANAGEMENT, async tx => {
      const row = await tx.get(STATES, id), state = row?.data;
      if (!state || state.used || state.expiresAt <= clock() || state.sessionId !== session.id ||
          state.scope?.tenantId !== session.scope.tenantId || state.scope?.userId !== session.scope.userId ||
          (state.personal === true) !== personal) {
        throw new PortalError('OAUTH_STATE_INVALID', '飞书授权已过期或地址不匹配，请重新连接。');
      }
      await tx.put(STATES, id, { ...state, used: true }, { expectedRevision: row.revision });
      return state;
    });
    const secret = await secretStore.get(session.scope, 'portal-oauth:' + id);
    await secretStore.set(session.scope, 'portal-oauth:' + id, { retired: true });
    if (!secret?.verifier || Boolean(secret.personalApp) !== personal) throw new PortalError('OAUTH_STATE_INVALID', '飞书授权需要重新开始。');
    return { session, connectionId: claimed.connectionId, codeVerifier: secret.verifier, ...(personal ? { personalApp: secret.personalApp } : {}) };
  }
  return { issue, redeem, authenticate, restore, logout, beginOAuth, claimOAuth };
}
