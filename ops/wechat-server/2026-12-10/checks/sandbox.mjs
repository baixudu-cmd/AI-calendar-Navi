// 旧100题使用的隔离日历和存储观察器：只保存合成内存数据，不加载配置、凭据或外部提供商。
const DEFAULT_NOW='2026-05-03T09:00:00+08:00';
const TIMEZONE='Asia/Shanghai';
const clone=value=>value===undefined?undefined:structuredClone(value);

// 测试器传入当前版本的两个纯内存工厂，确保待办和提醒沿用实际业务语义。
export function createSandbox(scenario={},options={}){
 const {createMemorySeedLiteStore,createMemoryWechatReminderStore}=options;
 if(typeof createMemorySeedLiteStore!=='function'||typeof createMemoryWechatReminderStore!=='function')throw Error('隔离环境需要当前运行时的待办与提醒纯内存工厂。');
 const now=scenario.now||DEFAULT_NOW;
 const events=(scenario.initialEvents||[]).map(normalizeEvent);
 const duplicateIds=events.map(event=>event.id);
 if(new Set(duplicateIds).size!==duplicateIds.length)throw Error('合成日历初始编号重复。');
 const seeds=clone(scenario.initialSeeds||[]),reminders=clone(scenario.initialReminders||[]),operations=[];
 const seedBackend=createMemorySeedLiteStore(seeds);
 const reminderBackend=createMemoryWechatReminderStore(reminders,clone(scenario.initialRecurringSeries||[]));
 const readonlyIds=new Set(scenario.readonlyEventIds||[]);
 const controls={visible:true,hiddenEventIds:new Set(),failures:clone(scenario.failures||[]),calendarError:scenario.calendarError||null};
 const stats={reads:0,creates:0,updates:0,deletes:0,writeAttempts:0,writeCount:0,readonlyDenied:0,failures:0,realCalendarWrites:0,realWechatSends:0,calendar:{},seed:{},reminder:{}};
 let nextId=1,queue=Promise.resolve();

 // 每次调用都记录尝试和真实变更，失败或只读拒绝不会被统计成写入成功。
 function begin(store,kind,input,method){
  const record={seq:operations.length+1,store,kind,method,input:logInput(input),ok:false,mutated:false,at:now};
  operations.push(record);stats[store][kind]=(stats[store][kind]||0)+1;
  if(store==='calendar'){if(kind==='list')stats.reads++;else stats.writeAttempts++;}
  return record;
 }
 // 将回调标为占位，避免把函数或闭包引用写进JSON报告。
 function logInput(input){return typeof input==='function'?{callback:true}:clone(input);}
 // 故障规则按调用消费，未指定remaining时只注入一次，Infinity表示持续失败。
 function injected(store,kind){
  const rule=controls.failures.find(rule=>(rule.store||'calendar')===store&&rule.kind===kind&&rule.remaining!==0);
  if(rule){if(rule.remaining!==Infinity)rule.remaining=(rule.remaining??1)-1;return rule;}
  if(store!=='calendar')return;
  if(controls.calendarError==='list_timeout'&&kind==='list')return {code:'network_error',message:'合成日历读取超时，请稍后再试。'};
  if(controls.calendarError==='permission_denied')return {code:'api_error',message:'合成日历权限不足，无法完成操作。'};
  if(controls.calendarError==='create_failed'&&kind==='create')return {code:'api_error',message:'合成日历创建失败。'};
 }
 // 故障返回只包含合成业务信息，异常不会产生任何外部请求。
 function fail(record,rule){
  stats.failures++;record.code=rule.code||'network_error';record.message=rule.message||'合成操作失败。';
  if(rule.throw){record.thrown=true;throw Error(record.message);}
  return {ok:false,code:record.code,message:record.message};
 }
 // 成功数据采用快照，调用方不能借返回引用绕过观察器改写日历。
 function success(record,data,mutated=false){
  record.ok=true;record.mutated=mutated;record.data=clone(data);
  if(mutated&&record.store==='calendar'){stats.writeCount++;stats[record.kind+'s']++;}
  return {ok:true,data:clone(data)};
 }
 // 稳定保留原编号；新编号只递增，不会在删除之后复用。
 function newId(){let id;do{id='synthetic-'+String(scenario.id||'scenario')+'-'+nextId++;}while(events.some(event=>event.id===id));return id;}
 // 只读来源在适配器内强制拒绝，不能依赖模型判断权限。
 function readonly(event){return readonlyIds.has(event.id)||event.readonly===true||event.readOnly===true||event.writable===false;}
 // 写后故障模拟远端已受理但回执丢失，可以延迟隐藏实际结果用于恢复测试。
 function finishWrite(record,event,rule,data=event){
  record.eventId=event.id;record.event=clone(event);record.mutated=true;
  if(rule?.afterMutation){stats.writeCount++;stats[record.kind+'s']++;if(rule.hideResults)controls.hiddenEventIds.add(event.id);return fail(record,rule);}
  return success(record,data,true);
 }
 const calendar={
  // 按区间重叠读取，跨日占用和全天事件不会因开始日期在前一天而消失。
  async listEvents(query={}){
   const record=begin('calendar','list',query,'listEvents'),rule=injected('calendar','list');if(rule)return fail(record,rule);
   const window=queryWindow(query);
   const data=controls.visible?events.filter(event=>!controls.hiddenEventIds.has(event.id)&&(!window||overlaps(event,window))):[];
   const result=success(record,data);if(controls.partialRead){result.complete=false;result.partial=true;record.complete=false;}return result;
  },
  // 创建只复现提供商已有的一小时默认，保留完整标题、备注、地点与提醒输入。
  async createEvent(draft){
   const record=begin('calendar','create',draft,'createEvent'),rule=injected('calendar','create');
   if(rule&&!rule.afterMutation)return fail(record,rule);
   if(!draft||typeof draft.title!=='string'||!draft.title.trim()||!draft.date||!draft.startTime)return fail(record,{code:'invalid_response',message:'合成创建参数缺少标题或明确时间。'});
   const start=localDateTime(draft.date+' '+draft.startTime);
   const end=draft.endTime?localDateTime((draft.endDate||draft.date)+' '+draft.endTime):clockAt(clock(start)+60*60000);
   if(clock(end)<=clock(start))return fail(record,{code:'api_error',message:'合成日程结束时间必须晚于开始时间。'});
   const event=normalizeEvent({...clone(draft),id:newId(),title:draft.title,start,end,...(draft.recurrence?{recurrence:ruleText(draft.recurrence)}:{})});
   events.push(event);return finishWrite(record,event,rule);
  },
  // 修改必须命中实际编号；保留未修改字段，并按生产mapper接收已补齐的绝对时间。
  async updateEvent({eventId,patch}={}){
   const record=begin('calendar','update',{eventId,patch},'updateEvent'),event=events.find(event=>event.id===eventId);
   if(!event)return fail(record,{code:'not_found',message:'合成日历没有这个日程。'});
   if(readonly(event)){stats.readonlyDenied++;record.readonlyDenied=true;return fail(record,{code:'api_error',message:'这场日程来自只读日历，没有修改权限。'});}
   const rule=injected('calendar','update');if(rule&&!rule.afterMutation)return fail(record,rule);
   if(!patch||typeof patch!=='object')return fail(record,{code:'api_error',message:'合成修改缺少补丁。'});
   record.beforeEvent=clone(event);const next=clone(event);
   for(const key of ['title','location','busy'])if(patch[key]!==undefined)next[key]=patch[key];
   if(patch.notes!==undefined){next.notes=patch.notes;next.description=patch.notes;}
   if(patch.date&&patch.startTime)next.start=localDateTime(patch.date+' '+patch.startTime);
   if(patch.date&&patch.endTime)next.end=localDateTime((patch.endDate||patch.date)+' '+patch.endTime);
   if(patch.recurrence)next.recurrence=ruleText(patch.recurrence);
   if(patch.reminderMinutes!==undefined)next.reminderMinutes=clone(patch.reminderMinutes);
   if(patch.reminderAtStart!==undefined)next.reminderAtStart=patch.reminderAtStart;
   if(next.end&&clock(next.end)<=clock(next.start))return fail(record,{code:'api_error',message:'合成修改的结束时间必须晚于开始时间。'});
   Object.assign(event,next);return finishWrite(record,event,rule);
  },
  // 删除只按编号移除可写对象；调用者仍负责原业务确认流程。
  async deleteEvent({eventId}={}){
   const record=begin('calendar','delete',{eventId},'deleteEvent'),index=events.findIndex(event=>event.id===eventId),event=events[index];
   if(!event)return fail(record,{code:'not_found',message:'合成日历没有这个日程。'});
   if(readonly(event)){stats.readonlyDenied++;record.readonlyDenied=true;return fail(record,{code:'api_error',message:'这场日程来自只读日历，没有删除权限。'});}
   const rule=injected('calendar','delete');if(rule&&!rule.afterMutation)return fail(record,rule);
   record.beforeEvent=clone(event);events.splice(index,1);return finishWrite(record,event,rule,{eventId});
  },
 };

 // 观察当前生产内存store，不仿写待办校验或重复提醒规则；每次写后更新同一个可见数组。
 function observeStore(backend,store,target,methods){
  const output={};
  for(const method of methods){if(typeof backend[method]!=='function')continue;
   output[method]=async(...args)=>{
    const record=begin(store,method==='list'||method==='listRecurringSeries'?'list':method,args.map(logInput),method),rule=injected(store,method);
    if(rule){fail(record,{...rule,throw:true});}
    try{
     const data=await backend[method](...args);
     if(method==='list')target.splice(0,target.length,...clone(data));
     if(method!=='list'&&method!=='listRecurringSeries'){target.splice(0,target.length,...clone(await backend.list()));record.mutated=true;}
     record.ok=true;record.data=clone(data);return clone(data);
    }catch(error){record.code='store_error';record.message='合成存储操作失败。';stats.failures++;throw error;}
   };
  }
  return output;
 }
 const seedStore=observeStore(seedBackend,'seed',seeds,['list','add','complete','update','updateLatest']);
 const reminderStore=observeStore(reminderBackend,'reminder',reminders,['list','listRecurringSeries','upsertRecurringSeries','upsertRecurringInstanceReminder','materializeRecurringSeries','addMany','cancelForEvents','markSent','markFailed']);
 // 提醒发送锁只串行执行传入回调；这个环境没有发送接口。
 reminderStore.withDispatchLock=run=>{const result=queue.then(run);queue=result.then(()=>undefined,()=>undefined);return result;};
 return {calendar,seedStore,reminderStore,events,seeds,reminders,operations,stats,controls};
}

// 旧fixture的uid和ISO时间转换为当前adapter格式，其余合成字段原样保留。
function normalizeEvent(source){
 const event=clone(source),id=event.id||event.uid;
 if(typeof id!=='string'||!id||typeof event.title!=='string')throw Error('合成日程必须有编号和标题。');
 event.id=id;event.start=localDateTime(event.start);if(event.end)event.end=localDateTime(event.end);
 if(event.description!==undefined&&event.notes===undefined)event.notes=event.description;
 if(event.notes!==undefined&&event.description===undefined)event.description=event.notes;
 return event;
}
// 本地格式直接校验；带时区ISO统一显示为上海时间，不使用执行机器的默认时区。
function localDateTime(value){
 if(typeof value!=='string')throw Error('合成日历缺少时间。');
 if(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2})?)?$/.test(value)){clock(value);return value.endsWith(':00')&&value.length===19?value.slice(0,16):value;}
 if(!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value)))throw Error('合成时间需要明确时区或本地日历格式。');
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:TIMEZONE,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(value));
 const read=type=>parts.find(part=>part.type===type)?.value;
 const seconds=read('second');return `${read('year')}-${read('month')}-${read('day')} ${read('hour')}:${read('minute')}${seconds==='00'?'':':'+seconds}`;
}
// UTC只作为本地日历的数值刻度，校验日期后才能比较或计算默认结束。
function clock(value){
 const match=/^(\d{4}-\d{2}-\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value||'');if(!match)throw Error('合成日期时间格式无效。');
 const iso=match[1]+'T'+(match[2]||'00')+':'+(match[3]||'00')+':'+(match[4]||'00')+'Z',time=Date.parse(iso);
 if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,19)!==iso.slice(0,19))throw Error('合成日期时间不存在。');return time;
}
// 默认结束时刻保持分钟精度，需要秒时保留实际秒数。
function clockAt(time){const iso=new Date(time).toISOString();return iso.slice(0,10)+' '+iso.slice(11,iso.slice(17,19)==='00'?16:19);}
// 日期查询包含整天，范围结束日期采用排他次日零点。
function queryWindow(query){
 const start=query.date||query.range?.startDate,end=query.date||query.range?.endDate;
 if(!start&&!end)return;
 if(!/^\d{4}-\d{2}-\d{2}$/.test(start||'')||!/^\d{4}-\d{2}-\d{2}$/.test(end||''))throw Error('合成查询需要完整日期范围。');
 const interval={start:clock(start),end:clock(end)+86400000};if(interval.end<=interval.start)throw Error('合成查询结束日期早于开始日期。');return interval;
}
// 全天缺省一天，定时事件缺省一小时；有结束值时沿用实际排他边界。
function overlaps(event,window){const start=clock(event.start),end=event.end?clock(event.end):start+(/^\d{4}-\d{2}-\d{2}$/.test(event.start)?86400000:3600000);return start<window.end&&window.start<end;}
// 只映射已结构化的daily/weekly规则，不猜自由文本或额外展开日程。
function ruleText(rule){if(typeof rule==='string')return rule;if(!rule||!['daily','weekly'].includes(rule.frequency))throw Error('合成重复规则无效。');return `FREQ=${rule.frequency==='daily'?'DAILY':'WEEKLY'};INTERVAL=${rule.interval??1}${rule.frequency==='weekly'?';BYDAY='+rule.byWeekday.join(','):''}${rule.count===undefined?'':';COUNT='+rule.count}`;}
