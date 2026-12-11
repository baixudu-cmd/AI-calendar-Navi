// 本人日历账户设置复用可信身份与日历目录；只提供列表和断开，不接收账户秘密。
import {normalizeScope} from '../persistence/shared.mjs';

// 公开错误不携带身份核验、密钥仓库或上游响应正文。
export class AccountConnectionError extends Error{
 // 错误分类供宿主区分未登录、账户不存在与暂时失败。
 constructor(code,message){super(message);this.name='AccountConnectionError';this.code=code;}
}
// 列表仅保留界面选择账户所需的信息，避免宿主将秘密字段意外透传。
function accountView(row){return {id:row.id,provider:row.provider,name:row.name,timezone:row.timezone};}
// 日历目录不公开供应商地址、令牌或凭据存储键。
function calendarView(row){return {id:row.id,accountId:row.accountId,provider:row.provider,name:row.name,writable:row.writable===true,timezone:row.timezone};}
// 宿主按每次请求核对本人身份；本模块不得直接注册为模型工具。
export function createAccountConnectionsService({calendars,authorize}={}){
 if(!calendars?.listAccounts||!calendars?.listCalendars||!calendars?.getDefaultTarget||!calendars?.revokeAccount||typeof authorize!=='function')throw new AccountConnectionError('INVALID_CONFIGURATION','日历账户设置尚未接通。');
 // 身份只能由宿主注入，微信文字不能指定其他人的范围。
 async function actor(scope,context){const owned=normalizeScope(scope);try{if(await authorize(owned,context)===false)throw Error('denied');}catch{throw new AccountConnectionError('ACCOUNT_CONNECTION_UNAUTHORIZED','请先核对当前微信或登录身份。');}return owned;}
 // 读取本人有效账户，默认目标由目录实际状态决定。
 async function list(scope,context={}){const owned=await actor(scope,context),[accounts,calendarsList,target]=await Promise.all([calendars.listAccounts(owned),calendars.listCalendars(owned),calendars.getDefaultTarget(owned)]);if(!Array.isArray(accounts)||!Array.isArray(calendarsList))throw new AccountConnectionError('ACCOUNT_CONNECTION_UNAVAILABLE','暂时无法读取日历账户。');return {accounts:accounts.map(accountView),calendars:calendarsList.map(calendarView),defaultCalendarId:target?.calendarId||null};}
 // 断开只接受一个本人账户编号，不能夹带日程、密码或上游地址。
 async function revoke(scope,input,context={}){const owned=await actor(scope,context);if(!input||typeof input!=='object'||Array.isArray(input)||![Object.prototype,null].includes(Object.getPrototypeOf(input))||Object.keys(input).some(key=>key!=='accountId')||typeof input.accountId!=='string'||!/^acct_[a-f0-9-]{36}$/.test(input.accountId))throw new AccountConnectionError('INVALID_ACCOUNT','请选择要断开的日历账户。');const result=await calendars.revokeAccount(owned,input.accountId);if(result?.revoked!==true||result.accountId!==input.accountId||!Number.isSafeInteger(result.calendarCount)||result.calendarCount<0)throw new AccountConnectionError('ACCOUNT_CONNECTION_UNCONFIRMED','日历账户的断开结果还需核对。');return {accountId:result.accountId,revoked:true,calendarCount:result.calendarCount,defaultCleared:result.defaultCleared===true,recordsPreserved:result.recordsPreserved===true,credentialsRetained:result.credentialsRetained===true,upstreamAuthorizationRevoked:false};}
 // 只保留可公开的错误分类，不传播异常正文。
 async function safe(method,args){try{return await method(...args);}catch(error){if(error instanceof AccountConnectionError)throw error;if(error?.code==='NOT_FOUND')throw new AccountConnectionError('ACCOUNT_NOT_FOUND','没有找到当前用户的日历账户。');throw new AccountConnectionError('ACCOUNT_CONNECTION_UNAVAILABLE','日历账户操作暂未完成，请稍后核对。');}}
 return {list:(...args)=>safe(list,args),revoke:(...args)=>safe(revoke,args)};
}
