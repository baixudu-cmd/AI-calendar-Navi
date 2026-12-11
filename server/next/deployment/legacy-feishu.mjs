// 原飞书业务桥只借用明确归属的服务器配置，完整保留旧执行语义和提交前资格核对。
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { recipientKey } from '../sync/personal-attendees.mjs';
import { createPersonalAttendeePort } from './personal-attendee-port.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'dotenv';
import { createHttp } from '../../calendar-connectors/http.mjs';
import { readHostFile } from '../runtime/config.mjs';
import { feishuEventValue } from '../connectors/writable-feishu.mjs';
import {feishuSync} from '../connectors/sync-feishu.mjs';
import {ConnectorError} from '../connectors/contracts.mjs';

// 只有本轮明确的日历mutation才需要领取权，tenant token获取不属于写日历。
function calendarMutation(url, method) { return method !== 'GET' && /^\/open-apis\/calendar\/v4\/calendars\//.test(url.pathname); }

// 受控绑定文件由部署器准备，公开客户端不能决定原个人日历归属。
export async function createLegacyFeishuFactory({ legacyDirectory, bindingsFile, envFile, liveFactory, tokenFactory, onWriteTiming, personalJobs, httpFactory = createHttp }) {
  if (![legacyDirectory, bindingsFile, envFile].every(value => typeof value === 'string' && path.isAbsolute(value))) throw Error('原日历桥需要显式绝对路径');
  const module = liveFactory ? undefined : await import(pathToFileURL(path.join(legacyDirectory, 'calendar/feishu/live-adapter.js')).href);
  const createLive = liveFactory || module.createLiveFeishuCalendarAdapter, context = new AsyncLocalStorage(), adapters = new Map(), nativeAdapters=new Map();
  // 单项查询复用原鉴权帮助函数，测试可注入合成结果，不复制或保存原授权。
  const getToken = tokenFactory || (async input => (await import(pathToFileURL(path.join(legacyDirectory, 'calendar/feishu/auth.js')).href)).fetchTenantAccessTokenWithExpiry(input));

  // 每次取桥重新核对管理文件；已经撤回的归属不会留在无限缓存中。
  return async (scope, target, writeContext = {}) => {
    // 授权等待期间可能撤回绑定，最终HTTP提交点仍需读取当前归属。
    const currentBinding = async () => {
      const bindings = JSON.parse(await readHostFile(bindingsFile, { privateFile: true }));
      if (bindings.version !== 1 || !Array.isArray(bindings.bindings)) throw Error('原日历归属资料无效');
      const matches = bindings.bindings.filter(row => row.scope?.tenantId === scope.tenantId && row.scope.userId === scope.userId && row.bindingId === target.bindingId && row.calendarId === target.externalCalendarId && row.enabled === true);
      if (matches.length !== 1) throw Error('原日历没有授予当前个人');
      return matches[0];
    };
    const binding = await currentBinding(), env = parse(await readHostFile(envFile, { privateFile: true }));
    if (env.LIVE_MAIN_CALENDAR_ENABLE_REAL_WRITE !== '1' || env.LIVE_MAIN_CALENDAR_CONFIRM_TEXT !== 'NAVI_WRITE_MAIN_CALENDAR' || env.FEISHU_MAIN_CALENDAR_ID !== binding.calendarId || !env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET) throw Error('原日历目标尚未核对');
    const config = { appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET, calendarId: binding.calendarId, timezone: binding.timezone || env.TIMEZONE || 'Asia/Shanghai', defaultAttendeeOpenId: env.FEISHU_DEFAULT_ATTENDEE_OPEN_ID };
    const cacheKey = createHash('sha256').update(JSON.stringify([scope, target.bindingId, config])).digest('hex');
    if (!adapters.has(cacheKey)) {
      const fetchImpl = async (value, init = {}) => {
        const url = new URL(value), current = context.getStore(), mutation = calendarMutation(url, init.method || 'GET');
        // 新建请求号沿用整轮稳定编号，未知结果不会生成另一个供应商请求。
        if (mutation && init.method === 'POST' && /\/events$/.test(url.pathname) && current?.requestId) url.searchParams.set('idempotency_key', current.requestId);
        const creating=mutation && init.method==='POST' && /\/events$/.test(url.pathname);
        const transport = httpFactory({ timeoutMs: 12000, beforeRequest: async () => {
          if (init.signal?.aborted) throw Error('原日历请求已取消');
          if (mutation) { await current?.currentBinding?.(); if (typeof current?.beforeWrite !== 'function' || await current.beforeWrite() === false) throw Error('原日历写入资格已变化'); }
          if (creating && current?.attempt) {
            if (init.signal?.aborted || current.attempt.closed) throw Error('原日历创建已取消');
            current.attempt.sent=true;
          }
        } });
        // 飞书明确拒绝时释放本地写前凭据；超时、服务器错误和无效回执都保留未知。
        const request=creating && current?.attempt ? async (...args)=>{
          try {
            const value=await transport(...args);
            if ([400,401,403,404,429].includes(value.status)) current.attempt.rejected=true;
            else if (value.status===200) {
              try { if ([193002,99991663,99991672].includes(JSON.parse(value.text)?.code)) current.attempt.rejected=true; }
              catch { /* 无法解析时保留未知结果。 */ }
            }
            return value;
          } catch(error) {
            if (error?.code==='AUTH_REQUIRED') current.attempt.rejected=true;
            throw error;
          }
        } : transport;
        // 只测原飞书新建和随后添加参与人，日志不含地址、日程或请求正文。
        const phase = onWriteTiming && mutation && init.method === 'POST' &&
          (/\/attendees$/.test(url.pathname) ? 'calendar.feishu.attendees' : /\/events$/.test(url.pathname) ? 'calendar.feishu.create' : undefined);
        if (!phase) {
          const response = await request(url.href, init);
          return new Response(response.status === 204 ? null : response.text, { status: response.status, headers: response.headers });
        }
        const started = performance.now();
        let status, providerCode, outcome = 'failed';
        try {
          const response = await request(url.href, init);
          status = response.status;
          if (response.text) {
            try { const code = JSON.parse(response.text).code; if (Number.isSafeInteger(code)) providerCode = code; }
            catch { outcome = 'failed'; }
          }
          if (status >= 200 && status < 300 && (status === 204 || providerCode === 0)) outcome = 'succeeded';
          return new Response(response.status === 204 ? null : response.text, { status: response.status, headers: response.headers });
        } finally {
          try { onWriteTiming({phase, durationMs:Math.round(performance.now()-started), outcome, status, providerCode}); }
          catch { /* 计时不能影响供应商结果。 */ }
        }
      };
      // 安装持久任务后，原客户端只负责创建；个人参与人由独立同步进程添加。
      const liveConfig = personalJobs && config.defaultAttendeeOpenId?.trim() ? {...config, defaultAttendeeOpenId: undefined} : config;
      const pending = Promise.resolve(createLive({ config: liveConfig, fetch: fetchImpl }));
      adapters.set(cacheKey, pending);
      pending.catch(() => { if (adapters.get(cacheKey) === pending) adapters.delete(cacheKey); });
    }
    const result = await adapters.get(cacheKey);
    if (!result.ok) { adapters.delete(cacheKey); throw Error('原飞书日历暂时无法连接'); }
    // 原生系列接口仍由原绑定管理，每次请求与子步骤写入都重新核对本轮资格。
    if(!nativeAdapters.has(cacheKey)){
      let cachedToken;
      const nativeJson=async(value,init={})=>{
        const {sourceStatus,...requestInit}=init;
        const checkedHttp=httpFactory({timeoutMs:12000,allowForbiddenResponse:sourceStatus===true,beforeRequest:async(url,request)=>{
          const current=context.getStore();await currentBinding();
          if (current?.checkPersonal) await current.checkPersonal();
          if(calendarMutation(new URL(url),request.method||'GET')){if(typeof current?.beforeWrite!=='function'||await current.beforeWrite()===false)throw new ConnectorError('STALE_WRITE','原飞书同步写入资格已经变化。');}
        }});
        if(!cachedToken||cachedToken.expiresAt<=Date.now()+60000){const response=await getToken({appId:config.appId,appSecret:config.appSecret,fetch:async(url,options)=>{const r=await checkedHttp(url,options);return new Response(r.text,{status:r.status,headers:r.headers});},timeoutMs:12000});if(response?.ok!==true||!response.data?.token)throw new ConnectorError('AUTH_REQUIRED','原飞书应用授权暂时无法核对。');cachedToken={value:response.data.token,expiresAt:Number.isFinite(response.data.expiresAt)?response.data.expiresAt:Date.now()+60000};}
        const response=await checkedHttp(value,{...requestInit,headers:{Authorization:'Bearer '+cachedToken.value,'Content-Type':'application/json',...requestInit.headers}});let data;try{data=response.status===204?undefined:JSON.parse(response.text);}catch{throw new ConnectorError('INVALID_RESPONSE','原飞书系列接口返回了无效结果。');}return{response,data};
      };
      // 权限来自完整目录中的真实角色；详情接口可能没有role字段。
      const authorize=async calendar=>{if(calendar?.id!==config.calendarId)throw new ConnectorError('INVALID_TARGET','原飞书同步只能访问已绑定日历。');await currentBinding();let pageToken;for(let page=0;page<50;page++){const url=new URL('https://open.feishu.cn/open-apis/calendar/v4/calendars');url.searchParams.set('page_size','100');if(pageToken)url.searchParams.set('page_token',pageToken);const result=await nativeJson(url.href),data=result.data?.data;if(result.data?.code!==0||!Array.isArray(data?.calendar_list))throw new ConnectorError('AUTH_REQUIRED','原飞书日历目录暂时无法核对。');const found=data.calendar_list.find(row=>row.calendar_id===config.calendarId);if(found){if(!['owner','writer'].includes(found.role))throw new ConnectorError('READ_ONLY','原飞书日历当前没有写入权限。');return found;}if(data.has_more===false)break;if(data.has_more!==true||!data.page_token||data.page_token===pageToken)throw new ConnectorError('INVALID_RESPONSE','原飞书日历目录没有完整读完。');pageToken=data.page_token;}throw new ConnectorError('READ_ONLY','原飞书日历不在已授权目录中。');};
      nativeAdapters.set(cacheKey,{
        ...feishuSync({authorize,json:nativeJson,account:{provider:'feishu',timezone:config.timezone}}),
        ...createPersonalAttendeePort(config,nativeJson),
      });
    }
    const native=nativeAdapters.get(cacheKey),nativeMethods=Object.fromEntries(['syncList','syncCreate','syncUpdate','syncDelete','syncGetEventStatus'].map(method=>[method,input=>context.run({beforeWrite:writeContext.beforeWrite,currentBinding},async()=>{await currentBinding();if(input?.calendar?.id!==config.calendarId)throw new ConnectorError('INVALID_TARGET','原飞书同步只能访问已绑定日历。');return native[method]({...input,calendar:{...input.calendar,id:config.calendarId}});})]));
    // 按真实编号核验日程；查询日期里缺项不能证明删除，任何不明结果都保留unknown。
    async function getEventStatus(eventId) {
      const unknown = { ok: false, status: 'unknown' };
      if (typeof eventId !== 'string' || !eventId.trim() || eventId.length > 4096 || /[\x00-\x1f\x7f]/.test(eventId)) return unknown;
      try {
        await currentBinding();
        // 获取token和读取日程均重查当前归属，已经创建的旧桥也不能越过撤回。
        const request = httpFactory({ timeoutMs: 12000, beforeRequest: async () => { await currentBinding(); } });
        const fetchToken = async (url, init = {}) => { const response = await request(url, init); return new Response(response.status === 204 ? null : response.text, { status: response.status, headers: response.headers }); };
        const token = await getToken({ appId: config.appId, appSecret: config.appSecret, fetch: fetchToken, timeoutMs: 12000 });
        await currentBinding();
        if (token?.ok !== true || typeof token.data?.token !== 'string' || !token.data.token.trim()) return unknown;
        const url = `https://open.feishu.cn/open-apis/calendar/v4/calendars/${encodeURIComponent(config.calendarId)}/events/${encodeURIComponent(eventId)}`;
        const sourceRequest = httpFactory({ timeoutMs: 12000, allowForbiddenResponse: true, beforeRequest: async () => { await currentBinding(); } });
        const response = await sourceRequest(url, { method: 'GET', headers: { Authorization: `Bearer ${token.data.token}` } });
        await currentBinding();
        const body = JSON.parse(response.text), success = response.status >= 200 && response.status < 300;
        if (((success || response.status === 404) && [193001, 193003].includes(body?.code) || response.status === 403 && body?.code === 193003)) return { ok: true, status: 'absent', definitive: true };
        if (!success || body?.code !== 0 || body.data?.event?.event_id !== eventId) return unknown;
        const raw = body.data.event;
        if (raw.status === 'cancelled') return { ok: true, status: 'absent', definitive: true };
        return { ok: true, status: 'present', event: feishuEventValue(raw) };
      } catch { return unknown; }
    }
    // 上游已经创建时，只汇报个人同步登记失败，不能把已建日程当作失败重提。
    async function createEvent(event, options={}) {
      const attendee=config.defaultAttendeeOpenId?.trim(), requestId=options.requestId || (personalJobs && attendee ? randomUUID() : undefined);
      const run=attempt=>context.run({beforeWrite:writeContext.beforeWrite,currentBinding,requestId,attempt},()=>result.data.createEvent(event,options));
      if (!personalJobs || !attendee) return run();
      if (typeof writeContext.beforeWrite!=='function') throw Error('缺少日历写入资格');
      const id=await personalJobs.begin(scope,target,recipientKey(config.appId,attendee),requestId);
      const attempt={sent:false,closed:false,rejected:false};
      let created;
      try { created=await run(attempt); }
      finally {
        // 已结束的创建不能在异步授权返回后再发出旧 HTTP 请求。
        attempt.closed=true;
        if (!created?.ok && (!attempt.sent || attempt.rejected)) await personalJobs.notCreated(scope,id);
      }
      if (!created?.ok) return created;
      try { await personalJobs.confirm(scope,id,created.data.id); }
      catch {
        // 事务可能已经提交，只补记同一真实编号，不重试创建或添加参与人。
        try { await personalJobs.confirm(scope,id,created.data.id); }
        catch { return {...created,postWriteWarning:'日程已创建，个人日历同步仍待核对。'}; }
      }
      return created;
    }
    // 每次后台外部请求重新读取当前目标身份，撤回、换人或取消写入都会停止。
    const personalMethods=Object.fromEntries(['personalAttendeeStatus','addPersonalAttendee'].map(name=>[name,(eventId,key)=>{
      const checkPersonal=async()=>{
        const latest=parse(await readHostFile(envFile,{privateFile:true}));
        if (latest.LIVE_MAIN_CALENDAR_ENABLE_REAL_WRITE!=='1' || latest.LIVE_MAIN_CALENDAR_CONFIRM_TEXT!=='NAVI_WRITE_MAIN_CALENDAR' || latest.FEISHU_MAIN_CALENDAR_ID!==config.calendarId || !latest.FEISHU_DEFAULT_ATTENDEE_OPEN_ID?.trim() || key!==recipientKey(latest.FEISHU_APP_ID,latest.FEISHU_DEFAULT_ATTENDEE_OPEN_ID.trim()) || key!==recipientKey(config.appId,config.defaultAttendeeOpenId?.trim())) throw Error('个人日历同步目标已经变化');
      };
      return context.run({beforeWrite:writeContext.beforeWrite,currentBinding,checkPersonal},async()=>{await currentBinding();await checkPersonal();return native[name](eventId);});
    }]));
    return {createEvent, ...personalMethods, ...Object.fromEntries(['listEvents', 'updateEvent', 'deleteEvent'].map(method => [method, (...args) => context.run({ beforeWrite: writeContext.beforeWrite, currentBinding }, () => result.data[method](...args))])), ...nativeMethods,getEventStatus };
  };
}
