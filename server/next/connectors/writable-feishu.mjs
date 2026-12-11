// 新飞书账户单次日程CRUD：使用原授权管理，写前重查来源，实例编号绝不退回母项。
import {eventTimes} from '../../calendar-connectors/time.mjs';
import {ConnectorError} from './contracts.mjs';
import {applyPatch,assertSnapshot,noSeriesPatch} from './mutations.mjs';
const BASE='https://open.feishu.cn/open-apis/calendar/v4/calendars';

// 转换官方日程字段，真实起止与重复信息留在当前来源中。
export function feishuEventValue(raw){const date=p=>p?.date||p?.date_time||(p?.timestamp!==undefined?new Date(Number(p.timestamp)*1000).toISOString():undefined);if(!raw?.event_id||!date(raw.start_time)||!date(raw.end_time))throw new ConnectorError('INVALID_RESPONSE','飞书返回的日程字段不完整。');return {id:raw.event_id,title:raw.summary||'未命名日程',start:date(raw.start_time),end:date(raw.end_time),allDay:!!raw.start_time.date,timezone:raw.start_time.timezone||'UTC',notes:raw.description||'',location:raw.location?.name||'',busy:String(raw.free_busy_status||'').toLowerCase()!=='free',reminderMinutes:(raw.reminders||[]).map(r=>r.minutes),...(raw.recurrence?{recurrence:{rule:raw.recurrence}}:{})};}
// 对已选重复实例使用原始时间戳后缀；母项与无法证明的例外来源拒绝执行。
function instanceBoundary(raw,id){if(raw.event_id!==id)throw new ConnectorError('INVALID_RESPONSE','飞书返回的日程编号不匹配。');if((raw.recurrence||raw.is_exception||raw.recurring_event_id)&&!/^.+_[1-9]\d*$/.test(id))throw new ConnectorError('UNSUPPORTED_RECURRENCE','请指定重复日程的某次实例；这次不会操作整个系列。');if(raw.status==='cancelled')throw new ConnectorError('NOT_FOUND','这次日程已取消，请先同步。');}
// 当前接口未公开原子版本参数，至少核对用户所见快照，遇到变化停止而不覆盖。
export function feishuMutations({authorize,json,account}){
 const path=(calendar,id)=>`${BASE}/${encodeURIComponent(calendar.id)}/events/${encodeURIComponent(id)}`;
 // 飞书业务错误码不能被HTTP成功掩盖，不转发上游错误正文。
 async function api(url,init={}){const result=await json(url,init,'飞书日历');if(result.data?.code!==0){const code=result.data?.code;if([193001,193003].includes(code))throw new ConnectorError('NOT_FOUND','这项飞书日程已不存在，请先同步。');if(code===193002)throw new ConnectorError('READ_ONLY','当前身份没有这项飞书日程的操作权限。');throw new ConnectorError('FEISHU_API','飞书未确认日历操作，请核对权限和日程状态。');}return result.data.data||{};}
 // 只发送明确修改字段；改时间时按官方要求同时提供开始和结束。
 async function update({calendar,eventId,patch,expectedEvent}){
  noSeriesPatch(patch);await authorize(calendar);const url=path(calendar,eventId),got=await api(url),raw=got.event;instanceBoundary(raw,eventId);
  const updateArrivalOnly=patch?.reminderAtStart!==undefined&&patch.reminderMinutes===undefined;
  const updateAdvanceOnly=patch?.reminderAtStart===undefined&&patch?.reminderMinutes!==undefined&&patch.reminderMinutes!==0;
  if((updateArrivalOnly||updateAdvanceOnly)&&(!Array.isArray(raw.reminders)||raw.reminders.some(item=>!Number.isSafeInteger(item?.minutes)||item.minutes<0||item.minutes>525600)))
   throw new ConnectorError('INVALID_RESPONSE','还没读到这场日程的提醒设置，原提醒保留。');
  const current=feishuEventValue(raw);assertSnapshot(expectedEvent,current,account.timezone||'UTC');
  const next=applyPatch(current,patch,account.timezone||'UTC'),body={need_notification:false};if(raw.organizer_calendar_id&&raw.organizer_calendar_id!==calendar.id&&Object.keys(next.patch).some(k=>!['busy','reminderMinutes','reminderAtStart'].includes(k)))throw new ConnectorError('READ_ONLY','当前身份不是此日程的组织者，不能修改这些字段。');if(next.patch.title!==undefined)body.summary=next.event.title;if(next.patch.notes!==undefined){if(next.event.notes==='')throw new ConnectorError('UNSUPPORTED_PATCH','飞书此接口的空描述不表示清除，暂不提交清空备注。');body.description=next.event.notes;}if(next.patch.location!==undefined){if(!next.event.location)throw new ConnectorError('UNSUPPORTED_PATCH','飞书此接口暂不支持可靠地清空地点。');body.location={name:next.event.location};}if(next.patch.busy!==undefined)body.free_busy_status=next.event.busy?'busy':'free';if(next.timeChanged){const times=eventTimes(next.event),point=(value,ms)=>next.event.allDay?{date:value}:{timestamp:String(Math.floor(ms/1000)),timezone:account.timezone||'UTC'};body.start_time=point(next.event.start,times.start);body.end_time=point(next.event.end,times.end);}if(next.patch.reminderMinutes!==undefined||next.patch.reminderAtStart!==undefined)body.reminders=next.event.reminderMinutes.map(minutes=>({minutes}));const result=await api(url,{method:'PATCH',body:JSON.stringify(body)});if(result.event?.event_id!==eventId)throw new ConnectorError('INVALID_RESPONSE','飞书已受理修改，但返回的日程编号不符，请同步核对，勿重复提交。');return feishuEventValue(result.event);
 }
 // 精确实例删除不改ID后缀，不请求整系列删除或额外通知工具。
 async function remove({calendar,eventId,expectedEvent}){await authorize(calendar);const url=path(calendar,eventId),got=await api(url);instanceBoundary(got.event,eventId);assertSnapshot(expectedEvent,feishuEventValue(got.event),account.timezone||'UTC');if(got.event.organizer_calendar_id&&got.event.organizer_calendar_id!==calendar.id)throw new ConnectorError('READ_ONLY','当前身份不是此飞书日程的组织者，暂不删除。');await api(url,{method:'DELETE'});return {eventId};}
 // 单项查询不受时间范围限制；只有供应商明确取消或不存在才证明删除。
 async function getEventStatus({calendar,eventId}){try{const got=await api(path(calendar,eventId),{sourceStatus:true}),raw=got.event;if(raw?.event_id!==eventId)throw new ConnectorError('INVALID_RESPONSE','飞书返回的日程编号不匹配。');if(raw.status==='cancelled')return {ok:true,status:'absent',definitive:true};return {ok:true,status:'present',event:feishuEventValue(raw)};}catch(error){if(error.code==='NOT_FOUND')return {ok:true,status:'absent',definitive:true};throw error;}}
 return {update,delete:remove,getEventStatus};
}
