// 把已绑定目录转换成旧 CalendarAdapter；所有来源及授权由宿主目录核对，不接受模型覆盖。
import {isDeepStrictEqual} from 'node:util';
import {queryValue,ConnectorError,failure} from './contracts.mjs';
import {connectorDraft,legacyEvent,exclusiveDate} from './events.mjs';
import {describeEventReference,isEventReference} from './references.mjs';
import {distinctCalendarEvents} from './event-views.mjs';
import {calendarWindow, sourceQueries, displaySourceEvent, overlapsCalendarWindow, sourcePatch} from './source-time.mjs';

const MAX_CONCURRENT_CALENDAR_READS = 4;

// 旧业务只提交日程字段，额外账户和 URL 参数不能覆盖宿主已绑定的日历。
function noOverride(value){if(!value||typeof value!=='object'||Array.isArray(value))return;for(const key of ['scope','tenantId','userId','calendarId','accountId','provider','url','credentials','target'])if(key in value)throw new ConnectorError('INVALID_TARGET','日历来源由已绑定账户决定，不能在日程参数中覆盖。');}
// 请求编号可供已有连接器幂等处理，不能夹带来源或任意程序选项。
function optionsValue(value={}){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>k!=='requestId')||value.requestId!==undefined&&(typeof value.requestId!=='string'||!value.requestId||value.requestId.length>1024))throw new ConnectorError('INVALID_OPTIONS','日历提交参数无效。');return value;}
// 适配器在预览时创建并保留target；它不会在每次写入时重新读取默认目标。
export function createBoundAdapter({scope,writeTarget,readTargets,resolveTarget,connectorFor,legacyFor,repository,referenceCollection,beforeWrite}){
 // 宿主核对可信范围和绑定目标，模型不能提供或替换写入资格。
 async function guard(operation,resolved,requestId){await resolveTarget(scope,resolved.locator);if(!beforeWrite)return;const result=await beforeWrite({scope:structuredClone(scope),target:structuredClone(resolved.locator),operation,...(requestId?{requestId}:{})});if(result===false)throw new ConnectorError('STALE_WRITE','本轮已失去写入资格，尚未提交日历修改。');}
 // 仅保存业务和供应商版本字段，不持久化凭据或任意额外元数据。
 function snapshot(event){const out={};for(const key of ['id','title','start','end','location','notes','busy','reminderMinutes','allDay','timezone','recurrence','url','etag','seriesId','recurrenceId'])if(event[key]!==undefined)out[key]=event[key];return JSON.parse(JSON.stringify(out));}
 const observed=new Map(), viewTimezone=writeTarget.timezone;
 const writableIds=new Set([writeTarget.calendarId]),readIds=new Set(readTargets.map(t=>t.calendarId));
 // 来源事实与引用同时发布；查询保存失败时明确告知不完整，不输出假的空列表。
 function referenceValue(resolved,event,idOverride,viewEvent){const relation=describeEventReference({scope,calendarId:resolved.row.id,provider:resolved.row.data.provider,event,timezone:resolved.row.data.timezone});const id=idOverride||relation.id;const timezone=resolved.row.data.timezone;viewEvent??=timezone===viewTimezone?event:displaySourceEvent(event,timezone);return {id,relation,mapped:{...legacyEvent(viewEvent,viewTimezone,id),...(relation.seriesId?{seriesId:relation.seriesId}:{}),...(event.recurrenceId!==undefined?{recurrenceId:event.recurrenceId}:{})}};}
 // 同一事务核对来源归属；事实相同时保留原版本，系列和实例仍分别保存真实映射。
 async function saveReference(resolved,event,idOverride,viewEvent){const {id,relation,mapped}=referenceValue(resolved,event,idOverride,viewEvent);await repository.transaction(scope,async tx=>{const old=await tx.get(referenceCollection,id);if(old&&(old.data.calendarId!==resolved.row.id||old.data.externalId!==event.id))throw new ConnectorError('INVALID_RESPONSE','日程引用与已有来源冲突，请先同步。');const next={referenceVersion:2,calendarId:resolved.row.id,externalId:event.id,deleted:false,kind:relation.kind,...(relation.seriesId?{seriesReferenceId:relation.seriesId,seriesExternalId:relation.seriesExternalId}:{}),...(relation.occurrenceStamp?{occurrenceStamp:relation.occurrenceStamp}:{}),snapshot:snapshot({...event,...(relation.seriesExternalId?{seriesId:relation.seriesExternalId}:{})})};if(!isDeepStrictEqual(old?.data,next))await tx.put(referenceCollection,id,next,{expectedRevision:old?.revision||0});});observed.set(id,snapshot(event));return mapped;}
 // 写入已发生后，即使内部引用保存失败，也保留成功事实与明确警告。
 async function writtenResult(resolved,result,referenceId){if(!result?.ok)return result||failure(new ConnectorError('INVALID_RESPONSE','日历来源没有返回执行结果。'));if(referenceId&&result.data?.id!==resolved.externalId)return {ok:false,code:'invalid_response',message:'日历已受理修改，但返回的实例编号不符，请先同步，勿重复提交。'};const event=referenceId?{...resolved.expectedEvent,...result.data}:result.data;let mapped;try{mapped=await saveReference(resolved,event,referenceId);}catch(error){try{mapped=referenceValue(resolved,event,referenceId).mapped;}catch{return {ok:false,code:'invalid_response',message:'日历已受理请求，但未能核对实际结果，请先同步，勿重复提交。'};}return {ok:true,data:mapped,postWriteWarning:[result.postWriteWarning,'日历已写入，但后续引用暂未保存，请先同步，勿重复提交。'].filter(Boolean).join('\n')};}return {...result,data:mapped};}
 // 读取引用时重新核对个人目录与写权限；没有真实来源记录的外部编号不能直接写入。
 async function resolveEvent(id){if(!isEventReference(id))throw new ConnectorError('NOT_FOUND','请先查询要操作的实际日程。');const ref=await repository.read(scope,referenceCollection,id);if(!ref||ref.data.deleted)throw new ConnectorError('NOT_FOUND','这项日程不在当前账户的有效引用中，请先查询。');if(!readIds.has(ref.data.calendarId)&&!writableIds.has(ref.data.calendarId))throw new ConnectorError('INVALID_TARGET','此日程不属于当前绑定的来源。');const resolved=await resolveTarget(scope,ref.data.calendarId);if(!resolved.row.data.writable)throw new ConnectorError('READ_ONLY','这项日程来自只读日历，不能修改或删除。');return {...resolved,referenceId:id,externalId:ref.data.externalId,expectedEvent:observed.get(id)||ref.data.snapshot};}
 // 获取原桥仅使用可信绑定；外部只读订阅不会借用个人飞书写权限。
 async function legacyAdapter(resolved,writeContext){const adapter=await legacyFor(scope,resolved,writeContext);if(!adapter?.listEvents||!adapter?.createEvent||!adapter?.updateEvent||!adapter?.deleteEvent)throw new ConnectorError('HOST_BRIDGE_REQUIRED','原日历业务适配未完整接入。');return adapter;}
 // 分段扩大查询时可以重复看到跨边界事件，需要相同来源事实才合并。
 async function sourceEvents(resolved,ranges,timezone){
  const seen=new Map();
  const legacy=resolved.account.data.mode==='legacy';
  const reader=legacy?await legacyAdapter(resolved):await connectorFor(scope,resolved.account);
  for(const {query,startDate,endDate} of ranges){
   const result=legacy?await reader.listEvents(query):await reader.list({calendar:resolved.calendar,startDate,endDate,timezone});
   const data=legacy?result?.data:result;
   if((legacy&&!result?.ok)||!Array.isArray(data)||result.complete===false||result.partial===true)throw new ConnectorError('SOURCE_INCOMPLETE','这个日历来源未能完整读取。');
   if(data.length>2000)throw new ConnectorError('RESPONSE_LIMIT','来源日程过多，请缩小查询范围。');
   const page=new Set();
   for(const event of data){
    const id=event?.id;
    if(page.has(id)||seen.has(id)&&!isDeepStrictEqual(seen.get(id),event))throw new ConnectorError('INVALID_RESPONSE','来源返回了重复编号，请先同步。');
    page.add(id);
    seen.set(id,event);
   }
   if(seen.size>2000)throw new ConnectorError('RESPONSE_LIMIT','来源日程过多，请缩小查询范围。');
  }
  return seen.values();
 }
 const adapter={
  target:Object.freeze(structuredClone(writeTarget)),
  readTargets:Object.freeze(readTargets.map(t=>Object.freeze(structuredClone(t)))),
  // 聚合所有已绑定来源；任何一个来源失败都会保留错误，不能将部分列表称为完整读取。
  async listEvents(query){
   let parsed;
   try{parsed=queryValue(query);}catch(error){return {...failure(error),complete:false,partial:false,sourceErrors:[]};}
   const events=[],sourceErrors=[];
   let window;
    // 同一批并行读取来源，按原顺序保存引用，避免多个引用事务争用同一个账户。
    for (let offset = 0; offset < readTargets.length; offset += MAX_CONCURRENT_CALENDAR_READS) {
     const group = readTargets.slice(offset, offset + MAX_CONCURRENT_CALENDAR_READS);
     const reads = await Promise.allSettled(group.map(async target => {
      const resolved = await resolveTarget(scope, target);
      const timezone = resolved.row.data.timezone;
      const foreign = timezone !== viewTimezone;
      if (foreign) window ??= calendarWindow(parsed, viewTimezone);
      const ranges = foreign ? sourceQueries(parsed, window, timezone) : [{...parsed, endDate: exclusiveDate(parsed.endDate)}];
      return {resolved, timezone, foreign, rows: await sourceEvents(resolved, ranges, timezone)};
     }));
     for (const [index, read] of reads.entries()) {
      try {
       if (read.status === 'rejected') throw read.reason;
       const {resolved, timezone, foreign, rows} = read.value;
       for (const event of rows) {
        const viewEvent = foreign ? displaySourceEvent(event, timezone) : event;
        if (foreign && !overlapsCalendarWindow(viewEvent, parsed, window)) continue;
        const mapped = await saveReference(resolved, event, undefined, viewEvent);
        events.push({provider: resolved.row.data.provider, calendarId: resolved.row.id, writable: resolved.row.data.writable, event, mapped});
       }
      } catch (error) {
       sourceErrors.push({calendarId: group[index].calendarId, ...failure(error, '这个日历来源读取失败，请检查账户。')});
      }
     }
    }
   if(sourceErrors.length)return {ok:false,code:'api_error',message:'部分日历来源未能完整读取，暂时无法确认安排。',complete:false,partial:events.length>0,sourceErrors};return {ok:true,data:distinctCalendarEvents(events,writeTarget.calendarId),complete:true,sourceErrors:[]};
  },
  // 单项来源核验不将日期查询缺项当作删除，也不把本地失活标记当作供应商证据。
  async getEventStatus(id){try{if(!isEventReference(id))throw new ConnectorError('NOT_FOUND','需要已读取的日程来源。');const ref=await repository.read(scope,referenceCollection,id);if(!ref||!readIds.has(ref.data.calendarId)&&!writableIds.has(ref.data.calendarId))throw new ConnectorError('INVALID_TARGET','日程不属于当前来源。');const resolved=await resolveTarget(scope,ref.data.calendarId);let result;if(resolved.account.data.mode==='legacy'){const bridge=await legacyAdapter(resolved);result=typeof bridge.getEventStatus==='function'?await bridge.getEventStatus(ref.data.externalId):{ok:false,status:'unknown'};}else{const connector=await connectorFor(scope,resolved.account);result=typeof connector.getEventStatus==='function'?await connector.getEventStatus({calendar:resolved.calendar,eventId:ref.data.externalId,expectedEvent:ref.data.snapshot}):{ok:false,status:'unknown'};}if(result?.ok&&result.status==='absent'&&result.definitive===true)return {ok:true,status:'absent',definitive:true};if(result?.ok&&result.status==='present'&&result.event?.id===ref.data.externalId)return {ok:true,status:'present',event:await saveReference(resolved,result.event,id)};return {ok:false,status:'unknown'};}catch(error){return {...failure(error),status:'unknown'};}},
  // 创建仅使用被冻结的默认目标，旧飞书原样保留现有重复及写入能力。
  async createEvent(draft,options){try{noOverride(draft);const supplied=optionsValue(options),resolved=await resolveTarget(scope,writeTarget);if(!resolved.row.data.writable)throw new ConnectorError('READ_ONLY','默认目标为只读日历，不能创建日程。');let result;if(resolved.account.data.mode==='legacy'){const bridge=await legacyAdapter(resolved,{beforeWrite:()=>guard('create',resolved,supplied.requestId)});await guard('create',resolved,supplied.requestId);result=await bridge.createEvent(structuredClone(draft),supplied);}else{if(draft?.recurrence!==undefined&&!resolved.row.data.capabilities.recurringCreate)throw new ConnectorError('UNSUPPORTED_RECURRENCE','这个日历连接目前不支持写入重复日程。');const connector=await connectorFor(scope,resolved.account);if(typeof connector.create!=='function')throw new ConnectorError('UNSUPPORTED_CREATE','这个来源不支持创建日程。');const payload=connectorDraft(draft,resolved.row.data.timezone);await guard('create',resolved,supplied.requestId);const event=await connector.create({calendar:resolved.calendar,event:payload,...supplied,beforeWrite:()=>guard('create',resolved,supplied.requestId)});result={ok:true,data:event};}return await writtenResult(resolved,result);}catch(error){return failure(error);}},
  // 旧业务提交{eventId,patch}，也兼容宿主显式(target,patch)；外部缺失接口绝不假报更新。
  async updateEvent(target,patch,options){try{const legacyShape=target&&typeof target==='object'&&'patch' in target;const id=typeof target==='string'?target:target?.eventId;const actualPatch=legacyShape?target.patch:patch;optionsValue(options);noOverride(target);noOverride(actualPatch);if(!actualPatch||typeof actualPatch!=='object'||Array.isArray(actualPatch))throw new ConnectorError('INVALID_EVENT','修改需要明确字段。');const resolved=await resolveEvent(id);const writePatch=sourcePatch(actualPatch,resolved.expectedEvent,resolved.row.data.timezone,viewTimezone);let result;if(resolved.account.data.mode==='legacy'){const bridge=await legacyAdapter(resolved,{beforeWrite:()=>guard('update',resolved)});await guard('update',resolved);result=await bridge.updateEvent({eventId:resolved.externalId,patch:structuredClone(writePatch)});}else{const connector=await connectorFor(scope,resolved.account);if(typeof connector.update!=='function')throw new ConnectorError('UNSUPPORTED_UPDATE','这个来源尚未接入修改接口。');await guard('update',resolved);const event=await connector.update({calendar:resolved.calendar,eventId:resolved.externalId,patch:structuredClone(writePatch),expectedEvent:resolved.expectedEvent,beforeWrite:()=>guard('update',resolved)});result={ok:true,data:event};}return await writtenResult(resolved,result,id);}catch(error){return failure(error);}},
  // 删除只操作已读且属于当前scope的真实引用，原桥返回成功才标记引用失活。
  async deleteEvent(target,options){try{optionsValue(options);noOverride(target);const id=typeof target==='string'?target:target?.eventId,resolved=await resolveEvent(id);let result;if(resolved.account.data.mode==='legacy'){const bridge=await legacyAdapter(resolved,{beforeWrite:()=>guard('delete',resolved)});await guard('delete',resolved);result=await bridge.deleteEvent({eventId:resolved.externalId});}else{const connector=await connectorFor(scope,resolved.account);if(typeof connector.delete!=='function')throw new ConnectorError('UNSUPPORTED_DELETE','这个来源尚未接入删除接口。');await guard('delete',resolved);const deleted=await connector.delete({calendar:resolved.calendar,eventId:resolved.externalId,expectedEvent:resolved.expectedEvent,beforeWrite:()=>guard('delete',resolved)});if(!deleted||deleted.eventId!==resolved.externalId)throw new ConnectorError('INVALID_RESPONSE','删除回执与原日程不符，请先同步。');result={ok:true,data:deleted};}if(!result?.ok)return result||failure(new ConnectorError('INVALID_RESPONSE','未能确认删除结果。'));try{await repository.transaction(scope,async tx=>{const current=await tx.get(referenceCollection,id);await tx.put(referenceCollection,id,{...current.data,deleted:true},{expectedRevision:current.revision});});}catch{return {ok:true,data:{eventId:id},postWriteWarning:'日历已删除，但本地引用暂未更新，请先同步，勿重复提交。'};}return {...result,data:{eventId:id}};}catch(error){return failure(error);}}
 };
 return Object.freeze(adapter);
}
