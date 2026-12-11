// 扩展已有连接器的修改与删除；复用其授权实例及受限HTTP，公开业务仍只使用目录适配器。
import {createCalendarConnector} from '../../calendar-connectors/index.mjs';
import {createHttp,jsonResult} from '../../calendar-connectors/http.mjs';
import {ConnectorError} from './contracts.mjs';
import {graphMutations} from './writable-graph.mjs';
import {feishuMutations} from './writable-feishu.mjs';
import {caldavMutations} from './writable-caldav.mjs';
import {caldavSync} from './sync-caldav.mjs';
import {feishuSync} from './sync-feishu.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';

// 所有凭据轮换仍由原连接器执行并等待原credentialsChanged回调保存。
export function createWritableCalendarConnector(account,options={}){
 const writes=new AsyncLocalStorage();
 // 同一授权实例共享刷新，但各轮提交资格随异步调用链隔离，OAuth请求不触发业务写入。
 const guarded={...options,async beforeRequest(url,init){await options.beforeRequest?.(url,init);const mutation=['POST','PATCH','PUT','DELETE'].includes(init.method.toUpperCase()),business=account.provider==='caldav'||account.provider==='microsoft'&&new URL(url).hostname==='graph.microsoft.com'&&new URL(url).pathname.includes('/events')||account.provider==='feishu'&&new URL(url).pathname.includes('/calendar/v4/calendars/')&&new URL(url).pathname.includes('/events');if(mutation&&business&&await writes.getStore()?.beforeWrite?.()===false)throw new ConnectorError('STALE_WRITE','本轮已失去写入资格，尚未提交日历修改。');}};
 const base=createCalendarConnector(account,guarded),http=createHttp(guarded),statusHttp=createHttp({...guarded,allowForbiddenResponse:true});
 // 修改前核对真实目录当前权限，避免注册时的旧writer标记掩盖后续撤权。
 async function authorize(calendar){const calendars=await base.discover(),current=calendars.find(c=>c.id===calendar.id);if(!current?.writable)throw new ConnectorError('READ_ONLY','当前身份没有这个日历的修改或删除权限。');return current;}
 // 宿主专用令牌入口不导出到日程HTTP或模型，禁止另起一套刷新流程。
 async function token(){if(typeof base.getAccessToken!=='function')throw new ConnectorError('AUTH_REQUIRED','日历授权管理器尚未接入修改接口。');return base.getAccessToken();}
 // JSON接口始终走原HTTPS/DNS固定策略，条件失败直接停止且不自动重试写入。
 async function json(url,init={},context='日历'){const {sourceStatus,...requestInit}=init;const response=await (sourceStatus?statusHttp:http)(url,{...requestInit,headers:{Authorization:`Bearer ${await token()}`,'Content-Type':'application/json',...init.headers}});if(response.status===412)throw new ConnectorError('VERSION_CONFLICT','这项日程已变化，请重新同步后再修改。');if([403,404].includes(response.status)&&sourceStatus===true){let data;try{data=JSON.parse(response.text);}catch{throw new ConnectorError('INVALID_RESPONSE','日程来源状态未能解析。');}return {response,data};}if(response.status===404)throw new ConnectorError('NOT_FOUND','这项日程已不存在，请先同步。');return {response,data:response.status===204?undefined:jsonResult(response,context)};}
 const ports={base,http,authorize,json,account};let methods={};
 if(account.provider==='microsoft')methods=graphMutations(ports);
 if(account.provider==='feishu')methods={...feishuMutations(ports),...feishuSync(ports)};
 if(account.provider==='caldav')methods={...caldavMutations(ports),...caldavSync(ports)};
 const wrapped={...base};for(const name of ['list','create','update','delete','getEventStatus','syncList','syncCreate','syncUpdate','syncDelete','syncGetEventStatus']){const method=methods[name]||base[name];if(method)wrapped[name]=input=>writes.run({beforeWrite:input.beforeWrite},()=>method(input));}return wrapped;
}
