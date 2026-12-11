// 统一业务API先验证身份再调用日程服务；账号设置不作为日程模型工具。
import { productAction } from './product-actions.mjs';
import {focusCommand} from '../core/focus.mjs';
import { isWechatJoin, wechatJoinToken } from '../identity/wechat-team.mjs';
import { teamErrorReply } from '../product/wechat-team.mjs';
import { IdentityError } from '../identity/validation.mjs';
const PUBLIC_AUTH = { register: 'register', login: 'login', verify_email: 'verifyEmail', request_verification: 'requestVerification', request_recovery: 'requestRecovery', recover_password: 'recoverPassword' };
const PRIVATE_AUTH = { logout: 'logout', team_create: 'createTenant', team_switch: 'switchTenant', team_invite: 'createInvitation', team_accept: 'acceptInvitation', team_member_update: 'setMembership', team_members: 'listMembers', wechat_bind_start: 'beginWechatBinding', wechat_bindings: 'listWechatBindings', wechat_unbind: 'unbindWechat' };

// 严格列出输入字段，避免公开请求夹带可信scope、授权出处或内部对象。
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw Object.assign(Error('请求字段无效'), { code: 'INVALID_REQUEST' });
  return value;
}

// 附件这里只同步有界元数据，读取后的正文由宿主明确放进text。
function attachments(value = []) {
  if (!Array.isArray(value) || value.length > 12) throw Error('附件数量无效');
  return value.map(item => {
    fields(item, ['name', 'size', 'type', 'contentStatus']);
    if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 240 || /[\x00-\x1f\x7f]/.test(item.name) || item.size !== undefined && (!Number.isSafeInteger(item.size) || item.size < 0)) throw Error('附件信息无效');
    for (const key of ['type', 'contentStatus']) if (item[key] !== undefined && (typeof item[key] !== 'string' || item[key].length > 100 || /[\x00-\x1f\x7f]/.test(item[key]))) throw Error('附件信息无效');
    return item;
  });
}

// 客户端身份与微信身份走不同验证入口，最后进入同一个个人会话。
export function createApplication({ identity, core, calendars, product, sync }) {
  async function request(envelope, context = {}) {
    fields(envelope, ['action', 'input']);
    const { action, input = {} } = envelope;
    if (typeof action !== 'string' || !/^[a-z_]{1,60}$/.test(action)) throw Object.assign(Error('请求操作无效'), { code: 'INVALID_REQUEST' });
    fields(input, Object.keys(input || {}));
    if(action==='personal_close_receipt'){fields(input,['receiptToken']);if(!product?.personalReceipt)throw Object.assign(Error('关闭回执暂未开放'),{code:'PERSONAL_DATA_UNAVAILABLE'});return {ok:true,...await product.personalReceipt.check(input)};}
    if (Object.hasOwn(PUBLIC_AUTH, action)) {
      if (Object.hasOwn(input, 'clientKey')) throw Error('来源身份由服务器确定');
      return { ok: true, ...await identity[PUBLIC_AUTH[action]]({ ...input, clientKey: context.clientKey || 'local' }) };
    }
    if (Object.hasOwn(PRIVATE_AUTH, action)) {
      if (Object.hasOwn(input, 'token')) throw Error('请使用登录会话身份');
      return { ok: true, ...await identity[PRIVATE_AUTH[action]]({ ...input, token: context.token }) };
    }
    if (action === 'wechat_bind_claim') { fields(input, ['bindingToken', 'envelope']); return { ok: true, ...await identity.claimWechatBinding(input) }; }
    if (action === 'wechat_message' || action === 'wechat_status') {
      fields(input, ['envelope']);
      const envelope = input.envelope;
      // 加入凭据必须出现在验签原文里，回复不进入模型或私人日程历史。
      if (action === 'wechat_message' && identity.joinWechatInvitation && isWechatJoin(envelope?.text)) {
        try {
          const principal = await identity.joinWechatInvitation({ envelope, invitationToken: wechatJoinToken(envelope.text) });
          await core.breakWechatBurst?.(principal.scope);
          if (principal.authProvider === 'wechat') await product?.notifications?.initialize(principal.scope, { bindingId: principal.bindingId }, { authorization: principal.authorization });
          return { ok: true, status: 'complete', reply: '你已加入 Navi。先发“日历设置”连接自己的日历；管理员还需要为你开通日程服务。你也可以发“我的称呼 张三”设置团队称呼。', conversationId: envelope.conversationId || 'default', messageId: envelope.messageId };
        } catch (error) { if (!(error instanceof IdentityError) || error.code === 'unauthorized' || error.code === 'channel_unavailable') throw error; return { ok: false, status: 'complete', reply: teamErrorReply(error), conversationId: envelope.conversationId || 'default', messageId: envelope.messageId }; }
      }
      const resolve = (action === 'wechat_status' && identity.resolveWechatStatus) || identity.resolveWechatOrUnbound || identity.resolveWechat;
      const principal = await resolve.call(identity, input);
      if (!principal) return { ok: false, status: 'complete', reply: '这个微信还没有接入 Navi。请让团队管理员发“邀请同事”，再把对方给你的加入指令发到这里。', conversationId: envelope.conversationId || 'default', messageId: envelope.messageId };
      if (action === 'wechat_message' && principal.authProvider === 'wechat') await product?.notifications?.initialize(principal.scope, { bindingId: principal.bindingId }, { authorization: principal.authorization });
      if (action === 'wechat_status') return await product?.controls?.result(principal.scope, envelope) || core.result(principal.scope, { conversationId: envelope.conversationId || 'default', messageId: envelope.messageId });
      const control = await product?.controls?.handle(principal, envelope);
      if (control) {
        await core.breakWechatBurst?.(principal.scope);
        return control;
      }
      await product?.onboarding?.assertActive(principal.scope, { authorization: principal.authorization });
      if(focusCommand(envelope.text))return core.handle({scope:principal.scope,authorization:principal.authorization,conversationId:envelope.conversationId||'default',messageId:envelope.messageId,text:envelope.text});
      // 新微信成员缺少个人资源时给出接入说明，不把底层模型错误发送给用户。
      if (principal.authProvider === 'wechat' && product?.onboarding) {
        const state = await product.onboarding.status(principal.scope, { authorization: principal.authorization });
        if (!state.checks.calendarConnected || !state.checks.defaultCalendarSelected) return { ok: false, status: 'complete', reply: '先发“日历设置”，连接自己的日历并选择新安排写到哪里，我就能帮你处理日程。', conversationId: envelope.conversationId || 'default', messageId: envelope.messageId };
        if (!state.checks.modelAssigned) return { ok: false, status: 'complete', reply: '你的日历已接好，管理员还需要为你开通日程服务。原来的安排没有改动。', conversationId: envelope.conversationId || 'default', messageId: envelope.messageId };
      }
      return core.handle({ scope: principal.scope, authorization: principal.authorization, conversationId: envelope.conversationId || 'default', messageId: envelope.messageId, text: envelope.text, inputMode: envelope.inputMode || 'text', captureRequested: envelope.captureRequested === true, verifiedWechatText: principal.authorization?.kind === 'wechat' && (!envelope.inputMode || envelope.inputMode === 'text') });
    }
    const principal = await identity.resolveSession({ token: context.token }), scope = principal.scope;
    const managed = await productAction({ action, input, principal, product, sync, calendars, fields });
    if (managed !== undefined) return managed;
    switch (action) {
      case 'me': fields(input, []); return { ok: true, user: principal.user, scope, role: principal.role };
      case 'chat': {
        fields(input, ['text', 'displayText', 'conversationId', 'messageId', 'mode', 'attachments']);
        await product?.onboarding?.assertActive(scope, { authorization: principal.authorization });
        if (input.displayText !== undefined && (typeof input.displayText !== 'string' || [...input.displayText].length > 2000)) throw Error('展示文字不能超过2000字');
        return core.handle({ ...input, attachments: attachments(input.attachments), scope, authorization: principal.authorization, conversationId: input.conversationId || 'default' });
      }
      case 'chat_history': fields(input, ['conversationId', 'afterSequence', 'limit']); return core.history(scope, input);
      case 'status': fields(input, ['conversationId']); return core.status(scope, input);
      case 'calendar_accounts': fields(input, []); return { ok: true, accounts: await calendars.listAccounts(scope), calendars: await calendars.listCalendars(scope), defaultTarget: await calendars.getDefaultTarget(scope) };
      case 'calendar_connect': fields(input, ['provider', 'name', 'timezone', 'credentials']); await product?.onboarding?.assertActive(scope, { authorization: principal.authorization }); return { ok: true, ...await calendars.registerAccount(scope, input) };
      case 'calendar_default': fields(input, ['calendarId']); await product?.onboarding?.assertActive(scope, { authorization: principal.authorization }); return { ok: true, target: await calendars.setDefaultTarget(scope, input.calendarId) };
      default: throw Object.assign(Error('没有这项日程操作'), { code: 'UNKNOWN_ACTION' });
    }
  }
  return { request };
}
