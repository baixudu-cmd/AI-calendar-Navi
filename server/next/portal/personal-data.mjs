// 个人资料门户动作复用已认证会话和CSRF；关闭完成后不再读取已失效的设置会话。
import {personalDataAction} from '../api/personal-data-actions.mjs';
// 页面状态只含规则和实际生命周期，不包含导出内容或一次性下载凭据。
export async function personalDataView({personalData,personalLifecycle},scope,context){if(!personalData||!personalLifecycle)return {available:false};return {available:true,exportPolicy:personalData.policy(),closePolicy:personalLifecycle.policy(),lifecycle:await personalLifecycle.status(scope,context)};}
// 返回undefined表示原门户继续分派，不能从页面传入scope或授权类型。
export async function personalPortalAction(services,session,request){if(typeof request?.action!=='string'||!request.action.startsWith('personal_'))return undefined;const result=await personalDataAction({...services,action:request.action,input:request.input||{},principal:{scope:session.scope,authorization:session.authorization}});if(!result)throw Object.assign(Error('没有这项个人资料操作。'),{code:'UNKNOWN_PERSONAL_ACTION'});return result;}
