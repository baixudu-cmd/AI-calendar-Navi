// 本人账户和复制设置独立于日程模型；宿主先取得可信principal再分派。
import {personalDataAction} from './personal-data-actions.mjs';
export async function productAction({ action, input, principal, product, sync, calendars, fields }) {
  const personal=await personalDataAction({action,input,principal,personalData:product?.personalData,personalLifecycle:product?.personalLifecycle});if(personal!==undefined)return personal;
  const scope = principal.scope, context = { authorization: principal.authorization };
  const service = () => { if (!product?.onboarding) throw Object.assign(Error('账户服务尚未接通'), { code: 'PRODUCT_UNAVAILABLE' }); return product.onboarding; };
  const mirror = async () => { await service().assertActive(scope, context); if (!sync) throw Object.assign(Error('日历复制尚未启用'), { code: 'SYNC_UNAVAILABLE' }); return sync; };
  if (product?.syncSettings && action.startsWith('sync_')) {
    const methods = {sync_list:'view',sync_preview:'preview',sync_refresh:'refresh',sync_confirm:'confirm',sync_status:'status',sync_pause:'pause',sync_resume:'resume',sync_resolve:'resolveConflict'};
    const method = methods[action]; if (!method) throw Object.assign(Error('没有这项同步操作'),{code:'UNKNOWN_ACTION'});
    if(action==='sync_list') { fields(input,[]); return {ok:true,...await product.syncSettings.view(scope,context)}; }
    return {ok:true,...await product.syncSettings[method](scope,input,context)};
  }
  switch (action) {
    case 'account_status': fields(input, []); return { ok: true, ...await service().status(scope, context) };
    case 'account_pause': fields(input, []); return { ok: true, ...await service().pause(scope, context) };
    case 'account_resume': fields(input, []); return { ok: true, ...await service().resume(scope, context) };
    case 'account_wechat_unbind': fields(input, ['bindingId']); return { ok: true, ...await service().unbindWechat(scope, input, context) };
    case 'calendar_connection_begin': fields(input, ['provider']); return { ok: true, ...await service().beginCalendarConnection(scope, input, context) };
    case 'calendar_connection_status': fields(input, ['sessionId']); return { ok: true, ...await service().connectionStatus(scope, input, context) };
    case 'calendar_connection_cancel': fields(input, ['sessionId']); return { ok: true, ...await service().revokeCalendarConnection(scope, input, context) };
    case 'calendar_disconnect': fields(input, ['accountId']); service(); return { ok: true, ...await product.connections.revoke(scope, input, context) };
    case 'usage_summary': fields(input, []); if (!product?.usage) throw Object.assign(Error('用量统计尚未启用'), { code: 'USAGE_UNAVAILABLE' }); return { ok: true, ...await product.usage.summary(scope) };
    case 'operations_summary': fields(input, ['from', 'to']); service(); return { ok: true, ...await product.operations.summary(scope, input) };
    case 'sync_list': fields(input, []); return { ok: true, pairs: await (await mirror()).list(scope) };
    case 'sync_preview': fields(input, ['leftCalendarId', 'rightCalendarId', 'range', 'name']); return { ok: true, ...await (await mirror()).preview(scope, input) };
    case 'sync_refresh': fields(input, ['pairId']); return { ok: true, ...await (await mirror()).refreshPreview(scope, input.pairId) };
    case 'sync_confirm': fields(input, ['pairId', 'previewVersion', 'confirmed']); return { ok: true, ...await (await mirror()).confirm(scope, input.pairId, { previewVersion: input.previewVersion, confirmed: input.confirmed }) };
    case 'sync_status': fields(input, ['pairId']); return { ok: true, ...await (await mirror()).status(scope, input.pairId) };
    case 'sync_pause': fields(input, ['pairId']); service(); if (!sync) throw Object.assign(Error('日历复制尚未启用'), { code: 'SYNC_UNAVAILABLE' }); return { ok: true, ...await sync.pause(scope, input.pairId) };
    case 'sync_resume': fields(input, ['pairId']); return { ok: true, ...await (await mirror()).resume(scope, input.pairId) };
    case 'sync_resolve': fields(input, ['pairId', 'conflictId', 'revision', 'choice', 'confirmed']); return { ok: true, ...await (await mirror()).resolveConflict(scope, input.pairId, input.conflictId, { revision: input.revision, choice: input.choice, confirmed: input.confirmed }) };
    default: return undefined;
  }
}
