// 微信团队管理使用固定命令，所有权限来自身份服务，日程模型不能调用这些操作。
import { IdentityError } from '../identity/validation.mjs';

// 仅匹配明确的管理命令，普通日程中出现成员和邀请等词不触发管理动作。
export function wechatTeamCommand(text) {
  if (typeof text !== 'string') return undefined; const value = text.trim();
  if (value === '邀请同事') return { kind: 'invite' };
  if (value === '团队成员' || value === '查看团队成员') return { kind: 'members' };
  const member = /^(停用成员|恢复成员)\s+([a-f0-9-]{36})$/i.exec(value);
  if (member) return { kind: 'member_status', userId: member[2], status: member[1] === '停用成员' ? 'inactive' : 'active' };
  const display = /^我的称呼\s+([^\r\n]+)$/.exec(value); if (display) return { kind: 'display_name', displayName: display[1] };
  return undefined;
}
// 只把固定身份分类转换成自然说明，供应商异常、凭据和服务器细节不进入微信回复。
export function teamErrorReply(error) {
  if (!(error instanceof IdentityError)) return '这次团队操作没有完成，请稍后核对。';
  const messages = { forbidden: '你目前没有这项团队管理权限。', unauthorized: '这次身份核对没有通过，请重新打开 Navi。', not_found: '我没有找到这个成员，请先发“团队成员”核对编号。', binding_conflict: '这个微信已有接入记录，我保留了原来的身份。', invalid_credential: '这份邀请已经失效或不适用于当前微信，请向邀请人领取新的邀请。', rate_limited: '你刚才尝试了多次，请稍后再试。', too_many_invitations: '还有未使用的邀请，请先使用或等它们过期。', invalid_input: '请核对这条团队指令。' };
  return Object.hasOwn(messages, error.code) ? messages[error.code] : '这次团队操作没有完成，请稍后核对。';
}
// 邀请原文只交给当前发送人，宿主会把需重放的回执保存在个人加密槽。
export async function executeWechatTeam({ identity, secretStore, scope, context, command }) {
  if (!identity?.createWechatInvitationForScope || !identity?.listMembersForScope || !identity?.setMemberForScope) return {ok:false,reply:'团队接入暂未开放。'};
  try {
    if (command.kind === 'invite') {
      if (!secretStore?.get || !secretStore?.set) return {ok:false,reply:'团队邀请暂未开放，请稍后再试。'};
      const value = await identity.createWechatInvitationForScope(scope, {}, context);
      return { private: true, reply: `把这条指令发给同事，让对方发给同一个 Navi：\n加入Navi ${value.invitationToken}\n邀请只供一人使用，24小时内有效。加入后，对方会单独连接自己的日历。` };
    }
    if (command.kind === 'members') {
      const value = await identity.listMembersForScope(scope, context), roles = { owner: '拥有者', admin: '管理员', member: '成员' };
      return value.items.length ? value.items.map(item => `${item.displayName || '成员'}（${roles[item.role] || '成员'}${item.status === 'inactive' ? '，已停用' : ''}）\n${item.userId}`).join('\n\n') + (value.partial ? '\n\n本次仅显示前200位成员。' : '') : '团队里暂时没有其他成员。';
    }
    if (command.kind === 'member_status') { await identity.setMemberForScope(scope, { userId: command.userId, status: command.status }, context); return command.status === 'inactive' ? '已停用这位成员的 Navi 接入，原来的日历和记录仍保留。' : '已恢复这位成员的 Navi 接入。'; }
    if (command.kind === 'display_name') { await identity.setWechatDisplayName(scope, { displayName: command.displayName }, context); return `好，我会在团队名单里称呼你为“${command.displayName.trim()}”。`; }
    return '我没有识别这条团队指令。';
  } catch (error) { return {ok:false,reply:teamErrorReply(error)}; }
}
