// 原生同步专用适配器保留完整系列与例外；模型仍使用普通实例CRUD，不能获得整组写入权限。
import {ConnectorError,queryValue,failure} from './contracts.mjs';
import {describeEventReference,isEventReference} from './references.mjs';
import {exclusiveDate} from './events.mjs';
import {connectorSeriesValue} from '../sync/series-contracts.mjs';
const REFERENCES='calendar-sync-references';
const EVENT_FIELDS=['id','title','start','end','allDay','timezone','notes','location','busy','recurrence','exceptions','url','etag'];
// 只保存本轮源事实，不把HTTP正文、凭据或未知提供方字段放入引用仓库。
function snapshot(event){const result=Object.fromEntries(EVENT_FIELDS.filter(key=>event[key]!==undefined).map(key=>[key,structuredClone(event[key])]));return JSON.parse(JSON.stringify(result));}
// 目录管理器注入自己的解析和连接器入口，这里不能从业务文本决定账号或服务器。
export function createSyncBoundAdapter({scope,target,resolveTarget,connectorFor,legacyFor,repository,beforeWrite}){
  const observed=new Map();
  // 每次调用重新解析个人归属，撤销连接会使旧同步适配器立即失效。
  async function resolved(){return resolveTarget(scope,target);}
  // 写入只能来自已领取的同步轮次；预览适配器不提供默认写权限。
  async function guard(){const value=await resolved();if(!value.row.data.writable)throw new ConnectorError('READ_ONLY','当前日历没有写入权限。');if(typeof beforeWrite!=='function'||await beforeWrite({scope:structuredClone(scope),target:structuredClone(target)})===false)throw new ConnectorError('STALE_WRITE','当前同步没有写入资格。');return true;}
  // Legacy仍留在原绑定上下文，新账户仍共用自己的受控续期管理。
  async function method(name,writing=false){const value=await resolved(),port=value.account.data.mode==='legacy'?await legacyFor(scope,value,writing?{beforeWrite:guard}:undefined):await connectorFor(scope,value.account);if(typeof port[name]!=='function')throw new ConnectorError('EXTENDED_SYNC_UNAVAILABLE','这个日历尚未接通原生系列同步。');return{value,call:port[name]};}
  // 普通事项沿用旧引用，完整系列使用既有稳定母项引用，另存同步私有快照。
  async function remember(value,event){if(!event||typeof event.id!=='string'||!event.id||event.id.length>4096)throw new ConnectorError('INVALID_RESPONSE','同步来源缺少稳定编号。');const relation=describeEventReference({scope,calendarId:value.row.id,provider:value.row.data.provider,event,timezone:value.row.data.timezone}),raw=snapshot(event);if(relation.kind==='instance')throw new ConnectorError('INVALID_RESPONSE','原生系列接口不能返回展开实例。');await repository.transaction(scope,async tx=>{const old=await tx.get(REFERENCES,relation.id);if(old&&(old.data.calendarId!==value.row.id||old.data.externalId!==event.id))throw new ConnectorError('INVALID_RESPONSE','同步引用与当前来源不一致。');await tx.put(REFERENCES,relation.id,{calendarId:value.row.id,externalId:event.id,kind:relation.kind,snapshot:raw,deleted:false},{expectedRevision:old?.revision||0});});observed.set(relation.id,structuredClone(raw));return{...raw,id:relation.id};}
  // 写回与单项核对只接受本日历已经持久保存的同步引用。
  async function reference(id,writing=false){if(!isEventReference(id))throw new ConnectorError('SOURCE_REQUIRED','请先读取这项同步来源。');const row=await repository.read(scope,REFERENCES,id),value=await resolved();if(!row||row.data.calendarId!==value.row.id)throw new ConnectorError('INVALID_TARGET','同步来源不属于本日历。');if(writing){const snapshot=observed.get(id);if(!snapshot)throw new ConnectorError('SOURCE_REQUIRED','请先核对本轮同步目标。');return{row:{...row,data:{...row.data,snapshot:structuredClone(snapshot)}},value};}return{row,value};}
  // 写入不返回未经保存的引用；日历已受理但引用失败会保留未知，不能自动重试。
  async function result(value,event){try{return{ok:true,data:await remember(value,event)};}catch{throw new ConnectorError('INVALID_RESPONSE','日历已受理请求，但来源引用尚未确认，请先核对，勿重复提交。');}}
  // 外部异常只保留固定分类，不暴露账户秘密或原始响应。
  const safe=call=>async(...args)=>{try{return await call(...args);}catch(error){return failure(error);}};
  return Object.freeze({nativeSync:true,target:Object.freeze(structuredClone(target)),
    // 日期窗口用于选择系列，返回的数据保留整组规则和所有例外。
    listEvents:safe(async query=>{const q=queryValue(query),{value,call}=await method('syncList'),listed=await call({calendar:value.calendar,startDate:q.startDate,endDate:exclusiveDate(q.endDate),timezone:value.row.data.timezone});if(listed?.complete!==true||!Array.isArray(listed.events)||listed.events.length>2000||new Set(listed.events.map(event=>event.id)).size!==listed.events.length)throw new ConnectorError('INCOMPLETE_READ','原生日历没有完整读完，本轮没有写入。');const data=[];for(const event of listed.events)data.push(await remember(value,event));await resolved();return{ok:true,complete:true,data};}),
    // 整组创建仍受本轮写前资格控制，例外的每个子步骤都交给同一日志回调。
    createEvent:safe(async(value,options={})=>{await guard();const port=await method('syncCreate',true),event=await port.call({calendar:port.value.calendar,event:connectorSeriesValue(value),requestId:options.requestId,progress:options.progress,beforeWrite:guard});return result(port.value,event);}),
    // 同步提交完整规范值，底层先比较目标快照与ETag，普通模型不能走此入口。
    updateEvent:safe(async(input,options={})=>{await guard();const ref=await reference(input.eventId,true),port=await method('syncUpdate',true),event=await port.call({calendar:port.value.calendar,eventId:ref.row.data.externalId,event:connectorSeriesValue(input.event),expectedEvent:ref.row.data.snapshot,requestId:options.requestId,progress:options.progress,beforeWrite:guard});if(event?.id!==ref.row.data.externalId)throw new ConnectorError('INVALID_RESPONSE','原生更新返回的母项编号不符。');return result(port.value,event);}),
    // 整组删除必须对应原生同步映射，不接受模型或日期查询猜出的母项编号。
    deleteEvent:safe(async(input,options={})=>{await guard();const ref=await reference(input.eventId,true),port=await method('syncDelete',true),response=await port.call({calendar:port.value.calendar,eventId:ref.row.data.externalId,expectedEvent:ref.row.data.snapshot,requestId:options.requestId,progress:options.progress,beforeWrite:guard});if(response?.eventId!==ref.row.data.externalId)throw new ConnectorError('INVALID_RESPONSE','原生删除未确认原母项编号。');await repository.transaction(scope,async tx=>{const old=await tx.get(REFERENCES,input.eventId);await tx.put(REFERENCES,input.eventId,{...old.data,deleted:true},{expectedRevision:old.revision});});return{ok:true,data:{eventId:input.eventId}};}),
    // 只接受供应商明确不存在或完整母项读取，不把窗口缺项当作删除。
    getEventStatus:safe(async id=>{const ref=await reference(id),port=await method('syncGetEventStatus'),state=await port.call({calendar:port.value.calendar,eventId:ref.row.data.externalId,expectedEvent:ref.row.data.snapshot});await resolved();if(state?.ok&&state.status==='absent'&&state.definitive===true)return{ok:true,status:'absent',definitive:true};if(state?.ok&&state.status==='present'&&state.event?.id===ref.row.data.externalId)return{ok:true,status:'present',event:await remember(port.value,state.event)};return{ok:false,status:'unknown'};})
  });
}
