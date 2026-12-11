// 连接飞书日历，支持应用凭据或用户访问令牌，不读取现有 Navi 配置。
import { createHttp, CalendarError, jsonResult } from './http.mjs';
import { eventTimes, rangeTimes } from './time.mjs';
import { createHash } from 'node:crypto';
const BASE='https://open.feishu.cn/open-apis';

// 转换飞书时间对象，全天日期保留排他结束日期。
function feishuEvent(e){const date=value=>value.date||value.date_time||new Date(Number(value.timestamp)*1000).toISOString();return {id:e.event_id,title:e.summary||'未命名日程',start:date(e.start_time),end:date(e.end_time),allDay:!!e.start_time.date,busy:String(e.free_busy_status||'').toLowerCase()!=='free',timezone:e.start_time.timezone||'UTC',location:e.location?.name||'',notes:e.description||'',reminderMinutes:(e.reminders||[]).map(r=>r.minutes),...(e.recurrence?{recurrence:{rule:e.recurrence.replace(/^RRULE:/,'')}}:{})};}

// 创建独立账户连接器，凭据只保留在当前实例内。
export function feishuConnector(account,options={}){
  const http=createHttp(options);let credentials={...account.credentials},token=credentials.accessToken,expiresAt=credentials.expiresAt||0,refreshing;
  const userIdentity=!!credentials.refreshToken||['user','user_access_token'].includes(credentials.type)||!!credentials.accessToken&&!['tenant','tenant_access_token'].includes(credentials.type);
  // 令牌字段不接受隐式转换或控制字符，避免损坏凭据进入刷新请求。
  function v3String(value){return typeof value==='string'&&value.length>0&&value.length<=16384&&value===value.trim()&&!/[\x00-\x1f\x7f]/.test(value);}
  // v3只按供应商真实期限计算，不能把缺少字段当作固定两小时。
  function v3Expiry(seconds){const value=Date.now()+seconds*1000;if(!Number.isSafeInteger(seconds)||seconds<=0||!Number.isSafeInteger(value))throw new CalendarError('飞书个人授权没有返回有效期限，请重新连接。','AUTH_REQUIRED');return value;}
  // v2首次授权也能迁移到v3续期；已经使用v3的实例拒绝退回v2凭据。
  function refreshVersion(current){return current?.oauthVersion==='v3'||credentials.oauthVersion==='v2'&&current?.oauthVersion==='v2';}
  // 新版刷新只交换一次令牌；保存与跨进程互斥交给宿主，不在此处猜测刷新是否成功。
  async function exchangeV3(current){if(!v3String(current?.refreshToken)||!v3String(current.appId)||!v3String(current.appSecret)||current.appId!==credentials.appId||!refreshVersion(current))throw new CalendarError('飞书个人授权需要重新连接。','AUTH_REQUIRED');const form=new URLSearchParams({grant_type:'refresh_token',client_id:current.appId,client_secret:current.appSecret,refresh_token:current.refreshToken});const result=jsonResult(await http('https://accounts.feishu.cn/oauth/v3/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:form.toString()}),'飞书个人授权');if(result.code!==0||!v3String(result.access_token)||!v3String(result.refresh_token)||result.token_type!=='Bearer')throw new CalendarError('飞书个人授权续期未完成，请重新连接。','AUTH_REQUIRED');return {...current,type:'user',oauthVersion:'v3',accessToken:result.access_token,refreshToken:result.refresh_token,expiresAt:v3Expiry(result.expires_in),...(result.refresh_token_expires_in!==undefined?{refreshExpiresAt:v3Expiry(result.refresh_token_expires_in)}:{}),...(typeof result.scope==='string'?{scope:result.scope}:{})};}
  // 协调器负责先保存再返回；没有协调器时沿原保存回调，绝不发布尚未保存的新令牌。
  async function refreshV3(){if(typeof options.coordinateUserRefresh!=='function'&&typeof options.credentialsChanged!=='function')throw new CalendarError('飞书个人授权续期缺少安全保存入口。','AUTH_REQUIRED');let attempted=false;const refresh=async current=>{if(attempted)throw new CalendarError('这次飞书续期已经尝试，不能重复提交。','AUTH_REQUIRED');attempted=true;return exchangeV3(current);};let next;try{if(typeof options.coordinateUserRefresh==='function')next=await options.coordinateUserRefresh({credentials:structuredClone(credentials),refresh});else{next=await refresh(credentials);await options.credentialsChanged(structuredClone(next));}}catch(error){if(error instanceof CalendarError)throw error;throw new CalendarError('飞书个人授权续期未完成，请稍后再试。','AUTH_REQUIRED');}if(!next||!refreshVersion(next)||next.appId!==credentials.appId||!v3String(next.accessToken)||!v3String(next.refreshToken)||!v3String(next.appSecret)||!Number.isSafeInteger(next.expiresAt)||next.expiresAt<=Date.now())throw new CalendarError('飞书个人授权续期结果未能核对。','AUTH_REQUIRED');credentials=structuredClone(next);connector.credentials=credentials;token=next.accessToken;expiresAt=next.expiresAt;return token;}
  // 刷新个人令牌时保持原身份，禁止失败后改用应用身份访问其他日历。
  async function refreshUser(){
    if(['v2','v3'].includes(credentials.oauthVersion))return refreshV3();
    if(!credentials.refreshToken||!credentials.appId||!credentials.appSecret)throw new CalendarError('飞书个人授权需要重新连接，或补充刷新令牌和原应用信息。','AUTH_REQUIRED');
    let response;
    if(credentials.oauthVersion==='v1'){
      const app=jsonResult(await http(`${BASE}/auth/v3/app_access_token/internal`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({app_id:credentials.appId,app_secret:credentials.appSecret})}),'飞书应用授权');
      if(app.code!==0||!app.app_access_token)throw new CalendarError('飞书原应用授权失败，请检查应用配置。','AUTH_REQUIRED');
      response=await http(`${BASE}/authen/v1/refresh_access_token`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${app.app_access_token}`},body:JSON.stringify({grant_type:'refresh_token',refresh_token:credentials.refreshToken})});
    }else response=await http(`${BASE}/authen/v2/oauth/token`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({grant_type:'refresh_token',client_id:credentials.appId,client_secret:credentials.appSecret,refresh_token:credentials.refreshToken})});
    const result=jsonResult(response,'飞书个人授权'),data=result.data||result;
    if(result.code!==undefined&&result.code!==0||!data.access_token)throw new CalendarError('飞书个人授权已失效，请重新连接此账户。','AUTH_REQUIRED');
    const next={...credentials,type:'user',accessToken:data.access_token,refreshToken:data.refresh_token||credentials.refreshToken,expiresAt:Date.now()+Number(data.expires_in||7200)*1000,...(data.refresh_token_expires_in?{refreshExpiresAt:Date.now()+Number(data.refresh_token_expires_in)*1000}:{})};
    // 先保存轮换后的令牌，避免后续请求失败时仍使用旧刷新令牌。
    await options.credentialsChanged?.(next);credentials=next;connector.credentials=next;token=next.accessToken;expiresAt=next.expiresAt;return token;
  }
  // 同一连接器并发请求共享一次刷新，刷新失败不自动重试一次性令牌。
  async function auth(force=false){if(!force&&token&&(!expiresAt||expiresAt>Date.now()+60000))return token;if(refreshing)return refreshing;refreshing=(async()=>{if(userIdentity)return refreshUser();if(!credentials.appId||!credentials.appSecret)throw new CalendarError('请提供飞书应用 ID 和应用密钥，或有效访问令牌。','AUTH_REQUIRED');const data=jsonResult(await http(`${BASE}/auth/v3/tenant_access_token/internal`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({app_id:credentials.appId,app_secret:credentials.appSecret})}),'飞书授权');if(data.code!==0||!data.tenant_access_token)throw new CalendarError('飞书应用授权失败，请检查应用配置。','AUTH_REQUIRED');token=data.tenant_access_token;expiresAt=Date.now()+data.expire*1000;return token;})();try{return await refreshing;}finally{refreshing=undefined;}}
  // 验证业务错误码，错误正文不向界面转发。
  async function api(path,init={},retry=true){const accessToken=await auth();let data;try{data=jsonResult(await http(`${BASE}${path}`,{...init,headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'}}),'飞书日历');}catch(error){if(error.code==='AUTH_REQUIRED'&&retry&&credentials.refreshToken){await auth(true);return api(path,init,false);}throw error;}if([99991663,99991668].includes(data.code)&&retry&&credentials.refreshToken){await auth(true);return api(path,init,false);}if(data.code!==0)throw new CalendarError(`飞书日历操作失败（错误码 ${Number(data.code)||'未知'}），请检查日历权限。`,'FEISHU_API');return data.data||{};}
  // 读取有限分页，超出范围时明确报错。
  async function pages(path){let page='',out=[];for(let n=0;n<50;n++){const data=await api(`${path}${path.includes('?')?'&':'?'}page_size=100${page?`&page_token=${encodeURIComponent(page)}`:''}`);out.push(...(data.calendar_list||data.items||[]));if(!data.has_more)return out;page=data.page_token;if(!page)throw new CalendarError('飞书日历分页数据无效。');}throw new CalendarError('飞书日历数据过多，请缩小查询范围。','RESPONSE_LIMIT');}
  const connector={credentials,
    // 宿主适配复用既有唯一授权管理，不向业务模型或HTTP暴露访问令牌。
    getAccessToken:()=>auth(),
    // 显式 calendarId 仍从详情读取真实权限，不假装账户可写。
    async discover(){const id=credentials.calendarId||account.calendarId;if(id){const data=await api(`/calendar/v4/calendars/${encodeURIComponent(id)}`),c=data.calendar||data;return[{id:c.calendar_id||id,name:c.summary||account.name||'飞书日历',writable:['owner','writer'].includes(c.role),provider:'feishu',accountId:account.id}];}return(await pages('/calendar/v4/calendars')).map(c=>({id:c.calendar_id,name:c.summary||'飞书日历',writable:['owner','writer'].includes(c.role),provider:'feishu',accountId:account.id}));},
    // 查询指定时间范围，接口返回的重复规则保留在事件中。
    async list({calendar,startDate,endDate,timezone='UTC'}){const range=rangeTimes({startDate,endDate,timezone}),out=new Map();if(range.end-range.start>366*86400000)throw new CalendarError('飞书单次查询范围不能超过一年。','INVALID_RANGE');for(let cursor=range.start;cursor<range.end;cursor+=30*86400000){const query=new URLSearchParams({start_time:String(Math.floor(cursor/1000)),end_time:String(Math.ceil(Math.min(cursor+30*86400000,range.end)/1000))}),data=await api(`/calendar/v4/calendars/${encodeURIComponent(calendar.id)}/events/instance_view?${query}`);if(data.has_more||(data.items||[]).length>=1000)throw new CalendarError('飞书日程超过单次查询范围，请缩小日期范围。','RESPONSE_LIMIT');for(const item of data.items||[])if(item.status!=='cancelled')out.set(item.event_id,feishuEvent(item));}return[...out.values()];},
    // 写入前检查权限和时间范围；飞书幂等键使用调用方的请求标识。
    async create({calendar,event,requestId}){if(!calendar.writable)throw new CalendarError('所选飞书日历没有写入权限。','READ_ONLY');if(event.recurrence?.rDates?.length||event.recurrence?.exDates?.length)throw new CalendarError('飞书创建接口暂不支持导入重复日程的补充和排除日期。','UNSUPPORTED_RECURRENCE');const times=eventTimes(event),point=(value,date)=>event.allDay?{date:value}:{timestamp:String(Math.floor(date/1000)),timezone:times.timezone};const body={summary:event.title,...(typeof event.busy==='boolean'?{free_busy_status:event.busy?'busy':'free'}:{}),start_time:point(event.start,times.start),end_time:point(event.end,times.end),description:event.notes||'',...(typeof event.location==='string'&&event.location.trim()?{location:{name:event.location.trim()}}:{}),reminders:(event.reminderMinutes||[]).map(minutes=>({minutes})),...(event.recurrence?.rule?{recurrence:event.recurrence.rule}:{})};const query=requestId?`?idempotency_key=${createHash('sha256').update(requestId).digest('hex')}`:'';const data=await api(`/calendar/v4/calendars/${encodeURIComponent(calendar.id)}/events${query}`,{method:'POST',body:JSON.stringify(body)});return feishuEvent(data.event);}
  };return connector;
}
