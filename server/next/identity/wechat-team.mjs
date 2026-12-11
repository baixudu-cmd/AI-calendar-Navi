// 微信团队接入复用身份管理事务；邀请码只建普通成员，不能复制日历、模型或邮箱验证资格。
import { randomUUID } from 'node:crypto';
import { IdentityError, input, id, name, token } from './validation.mjs';
import { digest, issueToken } from './crypto.mjs';

const INVITATIONS = 'identity_wechat_invitations';
// 只有签名覆盖的明确加入命令才能消费邀请，日程正文不能意外触发开户。
export function wechatJoinToken(text) { return typeof text === 'string' ? /^(?:加入Navi|加入 Navi)\s+([A-Za-z0-9_-]{43})$/i.exec(text.trim())?.[1] : undefined; }
// 同类格式错误也留在接入路径，不作为新日程交给模型。
export function isWechatJoin(text) { return typeof text === 'string' && /^(?:加入Navi|加入 Navi)(?:\s|$)/i.test(text.trim()); }

// 私有帮助函数由原身份服务注入，本模块没有公开读取管理范围的能力。
export function createWechatTeamIdentity({ transaction, currentScope, administrator, put, rows, time, memberKey, channel, channelKey, rate, limits }) {
  // 成员资格和来源凭据在同一事务内核对，解绑不能借用上一轮通过的身份。
  async function actor(tx, scope, context, requireWechat = false) {
    input(scope, ['tenantId', 'userId']); id(scope.tenantId); id(scope.userId); input(context, ['authorization']);
    const auth = context.authorization;
    if (!auth || !['wechat', 'session'].includes(auth.kind) || typeof auth.id !== 'string' || !/^[a-f0-9]{64}$/.test(auth.id) || requireWechat && auth.kind !== 'wechat') throw new IdentityError('unauthorized');
    input(auth, ['kind', 'id']);
    const principal = await currentScope(tx, scope.userId, scope.tenantId), source = await tx.get(auth.kind === 'wechat' ? 'identity_bindings' : 'identity_sessions', auth.id);
    if (!source || source.data.userId !== scope.userId || source.data.tenantId !== scope.tenantId || (auth.kind === 'wechat' ? source.data.status !== 'active' : source.data.revokedAt !== undefined || source.data.expiresAt <= time() || source.data.authVersion !== principal.user.authVersion)) throw new IdentityError('unauthorized');
    return { ...principal, source };
  }
  // 原生微信身份保留明确的验证来源，不能把空邮箱写成已验证邮箱。
  function principal(binding, user, membership) { return { scope: Object.freeze({ tenantId: binding.tenantId, userId: binding.userId }), bindingId: binding.bindingId, authorization: { kind: 'wechat', id: binding.bindingId }, role: membership.role, ...(user.authProvider === 'wechat' ? { authProvider: 'wechat' } : {}) }; }
  // 邀请者仍需保留原微信绑定与管理员角色，离开团队或解绑后未用邀请立即失效。
  async function inviter(tx, invitation) {
    let p; try { p = await currentScope(tx, invitation.inviterId, invitation.tenantId); administrator(p); } catch { throw new IdentityError('invalid_credential'); }
    const binding = await tx.get('identity_bindings', invitation.inviterBindingId);
    if (!binding || binding.data.status !== 'active' || binding.data.userId !== invitation.inviterId || binding.data.tenantId !== invitation.tenantId || binding.data.receivingAccountId !== (invitation.inviterReceivingAccountId ?? invitation.receivingAccountId)) throw new IdentityError('invalid_credential');
  }
  // 签发前核对邀请者当前绑定，独立通道还须没有已有成员或未消费的邀请。
  async function issueInvitation(scope, context, target) {
    await rate('wechat-invite-issue', digest(scope), context.authorization?.id, limits.channelAttempts);
    return transaction(async tx => {
      const p = await actor(tx, scope, context, true);
      administrator(p, Boolean(target));
      const at = time(), inviterReceivingAccountId = p.source.data.receivingAccountId;
      if (target?.invitationToken) {
        const prior = await tx.get(INVITATIONS, digest(target.invitationToken));
        if (prior) {
          const invitation = prior.data;
          if (invitation.inviterBindingId !== p.source.id || invitation.tenantId !== scope.tenantId ||
              invitation.receivingAccountId !== target.receivingAccountId ||
              invitation.targetPlatformUserId !== target.platformUserId || invitation.expiresAt <= at) {
            throw new IdentityError('invalid_credential');
          }
          return { invitationToken: target.invitationToken, expiresAt: invitation.expiresAt };
        }
      }
      const pending = await rows(tx, INVITATIONS, row => row.tenantId === scope.tenantId && row.usedAt === undefined && row.expiresAt > at);
      if (pending.length >= 20) throw new IdentityError('too_many_invitations', '还有未使用的邀请，请先使用或等待它们过期。');
      if (target) {
        const conflict = target.receivingAccountId === inviterReceivingAccountId ||
          target.platformUserId === p.source.data.platformUserId ||
          pending.some(row => row.data.receivingAccountId === target.receivingAccountId) ||
          (await rows(tx, 'identity_bindings', row => row.receivingAccountId === target.receivingAccountId)).length > 0;
        if (conflict) throw new IdentityError('binding_conflict', '独立微信通道已经绑定或发出邀请。');
      }
      const raw = target?.invitationToken ?? issueToken(), expiresAt = at + Math.min(limits.invitationMs, 86400000);
      const recipient = target ? { inviterReceivingAccountId, targetPlatformUserId: target.platformUserId } : {};
      await put(tx, INVITATIONS, digest(raw), {
        tenantId: scope.tenantId, inviterId: scope.userId, inviterBindingId: p.source.id,
        receivingAccountId: target?.receivingAccountId ?? inviterReceivingAccountId,
        ...recipient, role: 'member', createdAt: at, expiresAt,
      });
      return { invitationToken: raw, expiresAt };
    });
  }
  return {
    // 普通微信邀请仍限定在发邀请的原通道，不接受前端提供通道目标。
    async createWechatInvitationForScope(scope, value = {}, context = {}) {
      input(value, []);
      return issueInvitation(scope, context);
    },
    // 仅供服务器接入脚本调用。朋友扫码后才获得微信返回的接收账号与发送身份。
    async createPairedWechatInvitationForScope(scope, target, context = {}) {
      input(target, ['receivingAccountId', 'platformUserId', 'invitationToken']);
      id(target.receivingAccountId);
      id(target.platformUserId);
      if (target.invitationToken !== undefined) token(target.invitationToken);
      return issueInvitation(scope, context, target);
    },
    // 无绑定但签名正确的微信可以取得接入说明；伪造通道仍返回鉴权失败。
    async resolveWechatOrUnbound(value) {
      input(value, ['envelope']); const verified = await channel(value.envelope);
      return transaction(async tx => {
        const binding = await tx.get('identity_bindings', channelKey(verified));
        if (!binding) return null;
        if (binding.data.status !== 'active') throw new IdentityError('unauthorized');
        const p = await currentScope(tx, binding.data.userId, binding.data.tenantId);
        return principal(binding.data, p.user, p.membership);
      }, {readOnly:true});
    },
    // 开户、成员关系、微信绑定和邀请消费一次提交，失败不会遗留半个账户。
    async joinWechatInvitation(value) {
      input(value, ['envelope', 'invitationToken']); const verified = await channel(value.envelope), key = channelKey(verified);
      await rate('wechat-invite-join', key, key, limits.channelAttempts);
      let raw; try { raw = token(value.invitationToken); } catch { throw new IdentityError('invalid_credential'); }
      if (wechatJoinToken(value.envelope?.text) !== raw || value.envelope?.inputMode && value.envelope.inputMode !== 'text') throw new IdentityError('invalid_credential');
      return transaction(async tx => {
        const invitation = await tx.get(INVITATIONS, digest(raw)), binding = await tx.get('identity_bindings', key);
        if (!invitation || invitation.data.receivingAccountId !== verified.receivingAccountId ||
            invitation.data.targetPlatformUserId !== undefined && invitation.data.targetPlatformUserId !== verified.platformUserId) {
          throw new IdentityError('invalid_credential');
        }
        if (invitation.data.usedAt !== undefined) {
          if (invitation.data.usedByBindingId !== key || !binding || binding.data.status !== 'active' || binding.data.userId !== invitation.data.usedByUserId || binding.data.tenantId !== invitation.data.tenantId) throw new IdentityError('invalid_credential');
          const p = await currentScope(tx, binding.data.userId, binding.data.tenantId);
          return { joined: true, replay: true, ...principal(binding.data, p.user, p.membership) };
        }
        if (invitation.data.expiresAt <= time()) throw new IdentityError('invalid_credential');
        await inviter(tx, invitation.data);
        if (binding) throw new IdentityError('binding_conflict', '这个微信已有接入记录，原来的身份没有改变。');
        const userId = randomUUID(), tenantId = invitation.data.tenantId, at = time();
        const user = { userId, email: null, emailVerified: false, authProvider: 'wechat', wechatVerified: true, displayName: '微信成员', status: 'active', authVersion: 1, personalTenantId: tenantId, createdAt: at };
        const membership = { tenantId, userId, role: 'member', status: 'active' }, data = { bindingId: key, ...verified, userId, tenantId, status: 'active', createdAt: at };
        await put(tx, 'identity_users', userId, user); await put(tx, 'identity_memberships', memberKey(tenantId, userId), membership); await put(tx, 'identity_bindings', key, data);
        await put(tx, INVITATIONS, invitation.id, { ...invitation.data, usedAt: at, usedByBindingId: key, usedByUserId: userId }, invitation);
        return { joined: true, replay: false, ...principal(data, user, membership) };
      });
    },
    // 本人只查看当前团队的称呼和成员编号，不接触任何私人日历或邮箱。
    async listMembersForScope(scope, context = {}) {
      return transaction(async tx => {
        await actor(tx, scope, context); const members = await rows(tx, 'identity_memberships', row => row.tenantId === scope.tenantId), items = [];
        for (const member of members.slice(0, 200)) { const user = await tx.get('identity_users', member.data.userId); items.push({ userId: member.data.userId, displayName: user?.data.displayName || '', role: member.data.role, status: member.data.status }); }
        return { items, partial: members.length > 200 };
      });
    },
    // 微信管理指令只停用或恢复普通成员，拥有者和管理员不能被此入口误操作。
    async setMemberForScope(scope, value, context = {}) {
      input(value, ['userId', 'status']); id(value.userId); if (!['active', 'inactive'].includes(value.status)) throw new IdentityError('invalid_input');
      return transaction(async tx => {
        const p = await actor(tx, scope, context); administrator(p); const key = memberKey(scope.tenantId, value.userId), target = await tx.get('identity_memberships', key);
        if (!target) throw new IdentityError('not_found'); if (target.data.role !== 'member') throw new IdentityError('forbidden', '这个入口只管理普通成员。');
        if (target.data.status !== value.status) await put(tx, 'identity_memberships', key, { ...target.data, status: value.status }, target);
        return { userId: value.userId, status: value.status, privateDataPreserved: true };
      });
    },
    // 本人可以给团队称呼改名，名称不能代替成员编号授予任何权限。
    async setWechatDisplayName(scope, value, context = {}) {
      input(value, ['displayName']); const displayName = name(value.displayName, undefined);
      if (!displayName) throw new IdentityError('invalid_input');
      return transaction(async tx => { const p = await actor(tx, scope, context), user = await tx.get('identity_users', p.user.userId); await put(tx, 'identity_users', user.id, { ...user.data, displayName }, user); return { displayName }; });
    },
  };
}
