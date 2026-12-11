// 连接 Microsoft Graph 日历，并通过公共客户端设备代码流程获取和刷新授权。
import { createHttp, CalendarError, jsonResult } from './http.mjs';
import { eventTimes, rangeTimes } from './time.mjs';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = 'openid profile offline_access https://graph.microsoft.com/Calendars.ReadWrite';

// 校验租户参数，防止授权地址被任意替换。
function authUrl(tenant='common',path='token') { if(!/^[a-zA-Z0-9.-]{1,253}$/.test(tenant))throw new CalendarError('微软租户名称无效。');return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/${path}`; }
// 请求 OAuth 令牌；只返回可供界面判断的状态，不转发上游敏感错误文本。
async function oauth(params,fields,options,path='token') { if(!params.clientId)throw new CalendarError('请先配置 Microsoft 应用的客户端 ID。','CLIENT_ID_REQUIRED');const response=await createHttp(options)(authUrl(params.tenant,path),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:params.clientId,...fields}).toString()});let data;try{data=JSON.parse(response.text);}catch{throw new CalendarError('微软授权服务器返回的数据无效。');}if(data.error){if(['authorization_pending','slow_down'].includes(data.error))return {status:data.error==='slow_down'?'slow_down':'pending',interval:data.error==='slow_down'?10:5};throw new CalendarError(data.error==='expired_token'?'微软登录已过期，请重新登录。':data.error==='authorization_declined'?'你已取消微软登录。':'微软授权失败，请检查应用配置并重新登录。','AUTH_REQUIRED');}if(response.status>=400)throw new CalendarError(`微软授权失败（HTTP ${response.status}）。`);return data; }
// 发起设备登录；设备代码只供主进程保管，界面展示用户代码和微软登录网址。
export async function startMicrosoftDeviceLogin(params,options={}) { const data=await oauth(params,{scope:SCOPES},options,'devicecode');return {deviceCode:data.device_code,userCode:data.user_code,verificationUri:data.verification_uri,expiresIn:data.expires_in,interval:data.interval||5,message:data.message}; }
// 查询一次登录结果，调用方按 interval 节流，不在模块内无限轮询。
export async function pollMicrosoftDeviceLogin(params,options={}) { const data=await oauth(params,{grant_type:'urn:ietf:params:oauth:grant-type:device_code',device_code:params.deviceCode},options);if(data.status)return data;return {status:'complete',credentials:tokens(params,data)}; }
// 合并令牌和到期时间，保留微软未轮换的刷新令牌。
function tokens(previous,data) { return {clientId:previous.clientId,tenant:previous.tenant||'common',accessToken:data.access_token,refreshToken:data.refresh_token||previous.refreshToken,expiresAt:Date.now()+Number(data.expires_in||3600)*1000}; }
// 将 Graph 的 UTC 响应转换成统一事件字段。
function graphEvent(event) { const utc=value=>/[zZ]|[+-]\d{2}:\d{2}$/.test(value)?value:`${value}Z`;return {id:event.id,title:event.subject||'未命名日程',start:event.isAllDay?event.start.dateTime.slice(0,10):utc(event.start.dateTime),end:event.isAllDay?event.end.dateTime.slice(0,10):utc(event.end.dateTime),timezone:'UTC',allDay:!!event.isAllDay,busy:!['free','workingelsewhere'].includes(String(event.showAs||'').toLowerCase()),location:event.location?.displayName||'',notes:event.body?.content||event.bodyPreview||'',reminderMinutes:event.isReminderOn?[event.reminderMinutesBeforeStart]:[]}; }

// 创建一个 Microsoft 账户的连接器，日历读取使用 calendarView 展开重复日程。
export function microsoftConnector(account,options={}) {
  const http=createHttp(options);let credentials={...account.credentials};
  // 自动刷新过期令牌，并通知加密凭据存储更新。
  async function token(force=false) { if(!force&&credentials.accessToken&&(!credentials.expiresAt||credentials.expiresAt>Date.now()+60000))return credentials.accessToken;if(!credentials.refreshToken)throw new CalendarError('微软账户需要重新登录。','AUTH_REQUIRED');const data=await oauth(credentials,{grant_type:'refresh_token',refresh_token:credentials.refreshToken,scope:SCOPES},options);credentials=tokens(credentials,data);connector.credentials=credentials;await options.credentialsChanged?.(credentials);return credentials.accessToken; }
  // 每个分页链接只允许访问固定 Graph 域名，避免带令牌跳转其他服务。
  async function api(path,init={},retry=true) { const url=new URL(path,`${GRAPH}/`);if(url.origin!=='https://graph.microsoft.com')throw new CalendarError('微软日历分页地址无效。');const accessToken=await token();try{return jsonResult(await http(url.href,{...init,headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json',Prefer:'outlook.timezone="UTC", outlook.body-content-type="text"',...init.headers}}),'微软日历');}catch(error){if(error.code==='AUTH_REQUIRED'&&retry&&credentials.refreshToken){await token(true);return api(path,init,false);}throw error;} }
  // 聚合有限分页，保留全部真实日程，不默默截断。
  async function pages(path) { const result=[];for(let n=0;path&&n<50;n++){const data=await api(path);result.push(...(data.value||[]));path=data['@odata.nextLink'];}if(path)throw new CalendarError('微软日历数据超过单次同步范围，请缩小日期范围。','RESPONSE_LIMIT');return result; }
  const connector={credentials,
    // 宿主适配复用现有刷新与保存流程，不新增第二套账户授权。
    getAccessToken:()=>token(),
    // 列出账户可见日历，并保留写入权限。
    async discover(){return(await pages(`${GRAPH}/me/calendars?$top=100`)).map(c=>({id:c.id,name:c.name||account.name||'微软日历',writable:c.canEdit===true,provider:'microsoft',accountId:account.id}));},
    // 查询指定日历的单次日程与重复实例。
    async list({calendar,startDate,endDate,timezone='UTC'}){const range=rangeTimes({startDate,endDate,timezone}),query=new URLSearchParams({startDateTime:new Date(range.start).toISOString(),endDateTime:new Date(range.end).toISOString(),$top:'1000'});return(await pages(`${GRAPH}/me/calendars/${encodeURIComponent(calendar.id)}/calendarView?${query}`)).filter(e=>!e.isCancelled).map(graphEvent);},
    // 使用 transactionId 防止同一次提交因网络重试产生重复事件。
    async create({calendar,event,requestId}){if(!calendar.writable)throw new CalendarError('所选微软日历没有写入权限。','READ_ONLY');if(event.recurrence)throw new CalendarError('目前只支持向微软日历写入单次日程。','UNSUPPORTED_RECURRENCE');const times=eventTimes(event),reminders=event.reminderMinutes||[];if(reminders.length>1)throw new CalendarError('微软日历每个日程只支持一个提醒，请先选择一个。','UNSUPPORTED_REMINDER');const body={subject:event.title,...(typeof event.busy==='boolean'?{showAs:event.busy?'busy':'free'}:{}),start:{dateTime:event.allDay?`${event.start}T00:00:00`:new Date(times.start).toISOString().slice(0,-1),timeZone:event.allDay?times.timezone:'UTC'},end:{dateTime:event.allDay?`${event.end}T00:00:00`:new Date(times.end).toISOString().slice(0,-1),timeZone:event.allDay?times.timezone:'UTC'},isAllDay:!!event.allDay,body:{contentType:'text',content:event.notes||''},location:{displayName:event.location||''},isReminderOn:reminders.length>0,reminderMinutesBeforeStart:reminders[0]||0,...(requestId?{transactionId:requestId}:{})};const result=await api(`${GRAPH}/me/calendars/${encodeURIComponent(calendar.id)}/events`,{method:'POST',body:JSON.stringify(body)});return {...graphEvent(result),timezone:event.timezone||'UTC'};}
  };return connector;
}
