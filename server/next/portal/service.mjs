// 微信日历门户装配本人会话、苹果专用密码、飞书授权及同步设置，业务模型不参与账户管理。
import {personalDataView,personalPortalAction} from './personal-data.mjs';
import { createPortalSessions } from './sessions.mjs';
import { createConnectionFlows } from './connections.mjs';
import { PortalError, FEISHU_PERSONAL_CALLBACK, fields, portalAddress, publicError } from './contracts.mjs';
import { createFeishuOAuth } from './feishu-oauth.mjs';

export const PERSONAL_FEISHU_PRESET_KEY = 'portal-feishu-personal-preset:v1';

// 个人应用使用固定回调，前端只能提供自己的飞书应用凭据。
function personalFeishuApp(input) {
  fields(input, ['appId', 'appSecret']);
  const clientId = typeof input.appId === 'string' ? input.appId.trim() : '';
  const clientSecret = typeof input.appSecret === 'string' ? input.appSecret.trim() : '';
  if (!/^cli_[a-zA-Z0-9]{8,80}$/.test(clientId) || !/^[\x21-\x7e]{12,256}$/.test(clientSecret)) {
    throw new PortalError('INVALID_PERSONAL_FEISHU_APP', '请核对飞书后台的 App ID 和 App Secret。');
  }
  return { clientId, clientSecret };
}

// 苹果只接受专用密码，并固定到iCloud服务，页面不能提供任意服务器地址。
function appleAccount(input, timezone) {
  fields(input, ['email', 'appPassword', 'name', 'timezone']);
  if (typeof input.email !== 'string' || input.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) throw new PortalError('INVALID_APPLE_EMAIL', '请填写 Apple 账户邮箱。');
  const plain = typeof input.appPassword === 'string' ? input.appPassword.replace(/[ -]/g, '') : '';
  if (!/^[a-zA-Z]{16}$/.test(plain)) throw new PortalError('APPLE_APP_PASSWORD_REQUIRED', '请填写 Apple 生成的16位 App 专用密码。');
  if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80 || /[\x00-\x1f]/.test(input.name))) throw new PortalError('INVALID_ACCOUNT_NAME', '请填写简短的账户名称。');
  const zone = input.timezone || timezone; try { new Intl.DateTimeFormat('en', { timeZone: zone }); } catch { throw new PortalError('INVALID_TIMEZONE', '请选择有效时区。'); }
  return { provider: 'caldav', name: input.name?.trim() || '苹果日历', timezone: zone, credentials: { url: 'https://caldav.icloud.com/', username: input.email.trim(), password: plain.toLowerCase().match(/.{4}/g).join('-') } };
}

// 连接入口仅使用已验证身份，OAuth回调与首次链接均绑定到本人浏览器会话。
export function createCalendarPortal({ repository, secretStore, authorize, onboarding, connections, calendars, syncSettings, notifications, personalData, personalLifecycle, personalReceipt, usage, feishu, personalFeishuFactory = createFeishuOAuth, hosted, publicUrl, development = false, timezone = 'Asia/Shanghai', clock = Date.now, observe = async (_scope, _component, call) => call() }) {
  const origin = portalAddress(publicUrl, development), sessions = createPortalSessions({ repository, secretStore, authorize, clock });
  const personalCallback = new URL(FEISHU_PERSONAL_CALLBACK, origin).href;
  const active = (scope, context) => onboarding.assertActive(scope, context), flows = createConnectionFlows({ repository, secretStore, calendars, authorize: active, clock });
  // 飞书的 v2 令牌接口支持带 PKCE 的个人授权，续期沿用日历连接器。
  const personalProvider = app => personalFeishuFactory({ ...app, redirectUri: personalCallback, version: 'v2' });
  // 预配应用只从当前成员的密库读取；不接受客户端选择其他成员或应用。
  async function readPersonalPreset(scope) {
    const stored = await secretStore.get(scope, PERSONAL_FEISHU_PRESET_KEY);
    if (stored == null) return null;
    try { return personalFeishuApp(stored); }
    catch (error) { if (error instanceof PortalError) return null; throw error; }
  }
  // 新授权按当前成员的应用配置选择回调，旧版页面也走同一入口。
  async function startFeishu(session, context, app) {
    const provider = app ? personalProvider(app) : feishu;
    if (!provider) throw new PortalError('FEISHU_NOT_CONFIGURED', '飞书授权入口尚未配置，请稍后再试。');
    const id = await flows.begin(session.scope, 'feishu', context);
    const oauth = app ? await sessions.beginOAuth(session, id, app) : await sessions.beginOAuth(session, id);
    return { ok: true, authorizeUrl: provider.authorizationUrl(oauth), view: await view(session) };
  }
  // 只向本人展示目录与状态，模型账户和日历秘密不会进入view。
  async function view(session) {
    const context = { authorization: session.authorization }, scope = session.scope;
    await authorize(scope, context);
    const [listed, account, syncView, connection, presetAvailable] = await Promise.all([connections.list(scope, context), onboarding.status(scope, context), syncSettings ? syncSettings.view(scope, context) : { available: false, pairs: [], message: '同步暂未开放。' }, flows.latest(scope), readPersonalPreset(scope).then(Boolean)]);
    let usageView = null; if (usage) try { const value = await usage.summary(scope); usageView = { period: value.period, usedCalls: value.usedCalls, usedTokens: value.usedTokens, unknownUsageCalls: value.unknownUsageCalls }; } catch { /* 用量暂不可读时仍允许用户查看日历连接。 */ }
    return { ...listed, personal: await personalDataView({personalData,personalLifecycle},scope,context), account: { lifecycle: account.lifecycle }, sync: { ...syncView, allowEnable: syncView.canEnable === true }, connection, notifications: notifications ? await notifications.view(scope,context) : {available:false}, hosted: hosted ? await hosted.view(scope, context) : { available: false }, providers: { icloud: { available: true }, feishu: { available: Boolean(feishu) }, personalFeishu: { callbackUrl: personalCallback, presetAvailable } }, ...(usageView ? { usage: usageView } : {}) };
  }
  // 链接凭据放fragment，浏览器首次请求和代理访问日志都不会携带它。
  async function issueLink(scope, context) { const issued = await sessions.issue(scope, context); return { url: origin + '/connect#ticket=' + issued.ticket, expiresAt: issued.expiresAt }; }
  // 浏览器凭据只供HTTP设置HttpOnly Cookie，不把sessionToken放进页面JSON。
  async function bootstrap(input) {
    fields(input, ['ticket', 'sessionToken']);
    const result = input.ticket ? await sessions.redeem(input.ticket) : await sessions.restore(input.sessionToken);
    return { ...(result.sessionToken ? { cookieToken: result.sessionToken } : {}), csrfToken: result.csrfToken, view: await view(result.session) };
  }
  // 账户动作不进入对话队列，执行前再次核验本人身份和暂停状态。
  async function action(rawSession, request, csrf) {
    fields(request, ['action', 'input']); if (typeof csrf !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(csrf)) throw new PortalError('PORTAL_CSRF_INVALID', '请刷新日历设置页面后重试。', 403); const input = request.input || {}, session = await sessions.authenticate(rawSession, csrf), scope = session.scope, context = { authorization: session.authorization };
    fields(input, Object.keys(input));
    const personal=await personalPortalAction({personalData,personalLifecycle},session,request);
    if(personal!==undefined)return {...personal,...(personal.status==='closed_retained'?{loggedOut:true}:{})};
    switch (request.action) {
      case 'view': fields(input, []); break;
      case 'logout': fields(input, []); await sessions.logout(rawSession, csrf); return { ok: true, loggedOut: true };
      case 'notifications_update': {
        if(!notifications)throw new PortalError('NOTIFICATIONS_UNAVAILABLE','通知设置暂未开放。');
        await notifications.update(scope,input,context); break;
      }
      case 'hosted_ensure': case 'hosted_device_create': case 'hosted_feed_create': case 'hosted_revoke': {
        if (!hosted) throw new PortalError('HOSTED_UNAVAILABLE', '专属日历暂未开放。');
        if(request.action !== 'hosted_revoke') await active(scope, context);
        const methods = { hosted_ensure: 'ensure', hosted_device_create: 'createDevice', hosted_feed_create: 'createFeed', hosted_revoke: 'revoke' };
        const result = await hosted[methods[request.action]](scope, input, context);
        return { ok: true, ...(['hosted_device_create', 'hosted_feed_create'].includes(request.action) ? result : {}), view: await view(session) };
      }
      case 'connect_icloud': { await active(scope, context); const payload = appleAccount(input, timezone), id = await flows.begin(scope, 'icloud', context); await flows.stage(scope, id, payload, context); break; }
      case 'connect_feishu': {
        fields(input, []); await active(scope, context);
        return startFeishu(session, context, await readPersonalPreset(scope));
      }
      case 'connect_feishu_personal': {
        const usePreset = input.usePreset === true;
        if (usePreset) fields(input, ['usePreset']);
        await active(scope, context);
        const app = usePreset ? await readPersonalPreset(scope) : personalFeishuApp(input);
        if (!app) throw new PortalError('PERSONAL_FEISHU_PRESET_UNAVAILABLE', '你的预配飞书应用暂不可用，可以手动连接。');
        return startFeishu(session, context, app);
      }
      case 'retry_connection': fields(input, ['connectionId']); await flows.finish(scope, input.connectionId, context); break;
      case 'set_default': fields(input, ['calendarId']); await active(scope, context); await calendars.setDefaultTarget(scope, input.calendarId); break;
      case 'disconnect': fields(input, ['accountId']); await connections.revoke(scope, input, context); break;
      case 'sync_preview': case 'sync_confirm': case 'sync_refresh': case 'sync_pause': case 'sync_resume': case 'sync_resolve': case 'sync_reconcile': {
        if (!syncSettings) throw new PortalError('SYNC_UNAVAILABLE', '同步暂未开放。');
        const methods = { sync_preview: 'preview', sync_confirm: 'confirm', sync_refresh: 'refresh', sync_pause: 'pause', sync_resume: 'resume', sync_resolve: 'resolveConflict', sync_reconcile: 'reconcile' };
        await syncSettings[methods[request.action]](scope, input, context); break;
      }
      default: throw new PortalError('UNKNOWN_PORTAL_ACTION', '页面暂不支持这个操作。');
    }
    return { ok: true, view: await view(session) };
  }
  // 回调不相信query中的成功标志，只有一次性state和真实令牌交换通过才登记账户。
  async function callback(rawSession, input, personal = false) {
    fields(input, ['state', 'code', 'error', 'error_description']);
    const claimed = await sessions.claimOAuth(rawSession, input.state, personal);
    const { session, connectionId, codeVerifier, personalApp } = claimed, context = { authorization: session.authorization };
    if (input.error !== undefined) { await flows.failed(session.scope, connectionId, '你已取消飞书授权，现有日历没有改变。'); return { status: 'failed' }; }
    try {
      if (!personal && await readPersonalPreset(session.scope)) {
        throw new PortalError('FEISHU_APP_CHANGED', '请返回日历设置，用你的个人飞书应用重新授权。');
      }
      const provider = personal ? personalProvider(personalApp) : feishu;
      if (!provider) throw new PortalError('FEISHU_NOT_CONFIGURED', '飞书授权入口尚未配置。');
      await flows.exchanging(session.scope, connectionId, context);
      const credentials = await provider.exchange({ code: input.code, codeVerifier });
      const name = personal ? '飞书个人日历' : '飞书日历';
      await flows.stage(session.scope, connectionId, { provider: 'feishu', name, timezone, credentials }, context);
      return { status: 'success' };
    } catch (error) {
      const exposed = publicError(error), current = await flows.latest(session.scope);
      if (current?.status !== 'failed') await flows.failed(session.scope, connectionId, exposed.message, exposed.code);
      return { status: 'failed' };
    }
  }
  // 运行记录只保存组件、结果和耗时，绝不传入表单、授权码或令牌。
  const observedAction = async (raw, request, csrf) => { const session = await sessions.authenticate(raw); return observe(session.scope, String(request?.action).startsWith('personal_')?'identity':String(request?.action).startsWith('sync_') ? 'sync' : 'calendar', () => action(raw, request, csrf)); };
  const observedCallback = async (raw, input, personal) => { const session = await sessions.authenticate(raw); return observe(session.scope, 'calendar', async () => { const result = await callback(raw,input,personal); return {...result,ok:result.status==='success'}; }); };
  return { origin, issueLink, bootstrap,closeStatus:async input=>{if(!personalReceipt)throw new PortalError('PERSONAL_DATA_UNAVAILABLE','关闭回执暂未开放。');return {ok:true,...await personalReceipt.check(input)};}, action: observedAction, callback: observedCallback, sessions };
}
