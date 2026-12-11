// 个人资料动作只从宿主已核验principal派发，不进入日程模型工具或接受客户端scope。
import {personalFields} from '../product/personal-contracts.mjs';
export async function personalDataAction({action,input,principal,personalData,personalLifecycle}){
 const mapping={personal_export_create:[personalData,'createExport'],personal_export_download:[personalData,'downloadExport'],personal_export_revoke:[personalData,'revokeExport'],personal_close_preview:[personalLifecycle,'previewClose'],personal_close_confirm:[personalLifecycle,'confirmClose'],personal_close_status:[personalLifecycle,'status']};
 const selected=Object.hasOwn(mapping,action)?mapping[action]:undefined;if(!selected)return undefined;const [service,method]=selected;if(!service?.[method])throw Object.assign(Error('个人资料管理暂未开放。'),{code:'PERSONAL_DATA_UNAVAILABLE'});const context={authorization:principal.authorization};if(method==='status')personalFields(input,[]);return {ok:true,...await (method==='status'?service[method](principal.scope,context):service[method](principal.scope,input,context))};
}
