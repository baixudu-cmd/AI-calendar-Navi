// 同名日程按真实地点和开始顺序选择；合成替身检查重复绝对修改不再写入。
import {it,expect} from 'vitest';
import {createShortTermStateStore} from '../src/state/index.js';
import {findEventsByStructuredQuery} from '../src/agent-api/event-query.js';
import {handleCalendarAgentRequest} from '../src/agent-api/index.js';
import {resolveExecutableAction} from '../src/agent-api/update-flow.js';
import {resolvePendingDelete} from '../src/agent-api/delete-flow.js';
import {recordBusinessResolution,contextCandidate,businessResolutionQuestion} from '../src/state/business-resolution.js';
import {validateToolCall,toolCallToCalendarAction,TOOL_SCHEMAS} from '../src/tool-contract/index.js';
import {normalizeDecision} from '../src/contract/index.js';
const now='2026-05-03T09:00:00+08:00',date='2026-05-04';
// 事件只使用已归一化的本地日期时刻，不从用户原文猜日期或地点。
function event(id:string,start:string,location='腾讯会议',day=date):any{return {id,title:'项目同步',start:day+' '+start,end:day+' '+String(Number(start.slice(0,2))+1).padStart(2,'0')+start.slice(2),location,notes:'原备注'};}
// 每次读取真实内存事实，记录写入次数并支持合成权限和读取失败。
function fixture(events:any[]){
 const state=createShortTermStateStore(),reads:any[]=[],updates:any[]=[],reminders:any[]=[];let mode='normal',index=0;
 const calendar:any={listEvents:async(query:any)=>{reads.push(query);if(mode==='failed')return {ok:false,code:'network_error',message:'合成读取失败'};const start=query.date||query.range.startDate,end=query.date||query.range.endDate;return {ok:true,...(mode==='partial'?{partial:true}:{}),data:structuredClone(events.filter(e=>e.start.slice(0,10)>=start&&e.start.slice(0,10)<=end))};},updateEvent:async(input:any)=>{updates.push(input);const current=events.find(e=>e.id===input.eventId);if(current.readonly)return {ok:false,code:'api_error',message:'只读日历没有修改权限。'};const p=input.patch;if(p.startTime)current.start=p.date+' '+p.startTime;if(p.endTime)current.end=(p.endDate||p.date)+' '+p.endTime;for(const k of ['title','location','notes'])if(p[k]!==undefined)current[k]=p[k];return {ok:true,data:structuredClone(current)};}};
 const turn=(target:any,patch:any={startTime:'15:00'})=>handleCalendarAgentRequest({state,calendar,text:'修改这场日程',messageId:'target-selection-'+(++index),now,saveInteractionState:async()=>{},decisionClient:{decide:async()=>({type:'update_event',target,patch})}});
 return {state,calendar,events,reads,updates,turn,reminders,mode(value:string){mode=value;}};
}

it.each(['腾讯会议','办公室','Ａ座 2406'])('工具与业务合同都保留地点%s和顺序',location=>{
 const target={kind:'event_query',date,title:'项目同步',location,timeOrder:'latest'},validated=validateToolCall({toolName:'calendar.update_event',arguments:{target,patch:{notes:'备注'}}});
 expect(validated.ok).toBe(true);if(validated.ok)expect(toolCallToCalendarAction(validated.call)).toMatchObject({target});
 expect(normalizeDecision({type:'update_event',target,patch:{notes:'备注'}})).toMatchObject({ok:true,action:{target}});
});
it.each([{location:''},{location:23},{location:'办公室\u0000'},{location:'a'.repeat(2001)},{timeOrder:'last'},{timeOrder:2}])('非法选择字段%o必须拒绝，不能忽略后扩大匹配',fields=>{
 const target={kind:'event_query',date,title:'项目同步',...fields};expect(validateToolCall({toolName:'calendar.update_event',arguments:{target,patch:{notes:'备注'}}}).ok).toBe(false);expect(normalizeDecision({type:'update_event',target,patch:{notes:'备注'}})).toMatchObject({action:{type:'clarify',missing:['target']}});
});
it('修改、组合修改和删除Schema都明确声明新选择字段',()=>{
 for(const name of ['calendar.update_event','calendar.update_and_create_events','calendar.delete_event'] as const){const text=JSON.stringify(TOOL_SCHEMAS[name]);expect(text).toContain('timeOrder');expect(text).toContain('earliest');expect(text).toContain('latest');expect(text).toContain('location');}
});
it.each([['腾讯会议','腾讯会议'],['办公室','办公室'],['Ａ座 2406','a座2406']])('真实地点%s可直接确定同名事项',async(location,queryLocation)=>{
 const f=fixture([event('wrong','10:00','其他地点'),event('right','11:00',location)]);
 const r=await f.turn({kind:'event_query',date,title:'项目同步',location:queryLocation});expect(r.ok).toBe(true);expect(f.updates).toHaveLength(1);expect(f.updates[0].eventId).toBe('right');expect(f.events[0].start).toBe(date+' 10:00');
});
it('地点只接受规范化后完整一致，不因片段包含而选另一个地点',async()=>{
 const f=fixture([event('a','10:00','办公室旁咖啡厅')]);const r=await f.turn({kind:'event_query',date,title:'项目同步',location:'办公室'});expect(r.ok).toBe(false);expect(f.updates).toHaveLength(0);
});
it.each([
 ['earliest',[event('late','16:00'),event('early','09:00'),event('mid','13:00')],'early'],
 ['latest',[event('mid','13:00'),event('late','16:00'),event('early','09:00')],'late'],
 ['latest',[event('early','16:00','腾讯会议',date),event('late','09:00','腾讯会议','2026-05-05')],'late'],
] as const)('顺序%s来自真实时刻而非返回数组顺序',async(order,events,id)=>{
 const f=fixture(structuredClone([...events]));const target:any={kind:'event_query',range:{startDate:date,endDate:'2026-05-05'},title:'项目同步',timeOrder:order};const result=await findEventsByStructuredQuery(target,f.state,f.calendar,{now});expect(result).toMatchObject({ok:true,events:[{id}]});expect(f.reads).toHaveLength(1);
});
it('先按地点过滤，再选该地点最晚的一场，不选另一地点更晚会议',async()=>{
 const f=fixture([event('a','09:00'),event('b','11:00'),event('other','17:00','办公室')]);const r=await f.turn({kind:'event_query',date,title:'项目同步',location:'腾讯会议',timeOrder:'latest'});expect(r.ok).toBe(true);expect(f.updates[0].eventId).toBe('b');
});
it.each(['earliest','latest'] as const)('同时开始的%s候选仍要选择，且展示地点区别',async timeOrder=>{
 const f=fixture([event('a','10:00','腾讯会议'),event('b','10:00','办公室')]);const r=await f.turn({kind:'event_query',date,title:'项目同步',timeOrder});expect(r.actionType).toBe('clarify');expect(f.updates).toHaveLength(0);expect(r.reply).toContain('腾讯会议');expect(r.reply).toContain('办公室');expect(f.state.snapshot().pending_resolution?.candidates).toHaveLength(2);
});
it('候选重启后仍保留地点供续接，序号不能代替真实对象',()=>{
 const f=fixture([]),candidates=[contextCandidate(event('a','10:00','腾讯会议'),1)!,contextCandidate(event('b','11:00','办公室'),2)!];recordBusinessResolution({state:f.state,now,resolution:{kind:'target',candidateRefs:candidates.map(c=>c.ref)},candidates});const restored=createShortTermStateStore(JSON.parse(JSON.stringify(f.state.snapshot()))).snapshot().pending_resolution!;expect(restored.candidates.map(c=>c.location)).toEqual(['腾讯会议','办公室']);expect(businessResolutionQuestion(restored,restored.candidates)).toContain('办公室');
});
it('地点和顺序同样用于删除预览，不直接删除或猜同名目标',async()=>{
 const f=fixture([event('a','09:00'),event('b','11:00'),event('other','16:00','办公室')]);const r=await resolvePendingDelete({type:'request_delete_event',target:{kind:'event_query',date,title:'项目同步',location:'腾讯会议',timeOrder:'latest'}},f.state,f.calendar,{now});expect(r).toMatchObject({ok:true,pendingDelete:{eventId:'b'}});expect(f.updates).toHaveLength(0);
});
it.each(['partial','failed'])('读取%s时地点和顺序也不能绕过完整性检查',async mode=>{
 const f=fixture([event('a','09:00'),event('b','11:00')]);f.mode(mode);const r=await f.turn({kind:'event_query',date,title:'项目同步',location:'腾讯会议',timeOrder:'latest'});expect(r.ok).toBe(false);expect(f.updates).toHaveLength(0);
});
it('只读场次经地点和顺序选中后仍保留权限拒绝',async()=>{
 const f=fixture([event('a','09:00'),{...event('ro','11:00'),readonly:true}]);const r=await f.turn({kind:'event_query',date,title:'项目同步',location:'腾讯会议',timeOrder:'latest'});expect(r.ok).toBe(false);expect(r.reply).toContain('只读');expect(f.events[1].start).toBe(date+' 11:00');
});
it.each([{startTime:'15:00'},{startTime:'15:00',notes:'新备注'},{startTime:'15:00',location:'新地点'}])('重复同场绝对修改%o只回读，不再写入',async patch=>{
 const f=fixture([event('a','10:00')]),target:any={kind:'event_query',date,title:'项目同步',location:'腾讯会议'};
 expect((await f.turn(target,patch)).ok).toBe(true);expect(f.updates).toHaveLength(1);
 const r=await f.turn({kind:'last_event',eventId:'a'},patch);expect(r.ok).toBe(true);expect(r.calendarChanged).toBe(false);expect(r.reply).toContain('没有再次修改');expect(f.updates).toHaveLength(1);expect(f.state.snapshot().last_event?.eventId).toBe('a');
});
it('相同开始时刻但不同备注仍执行，不能只比较时间',async()=>{
 const f=fixture([event('a','15:00')]);expect((await f.turn({kind:'event_query',date,title:'项目同步'},{startTime:'15:00',notes:'新备注'})).ok).toBe(true);expect(f.updates).toHaveLength(1);expect(f.events[0].notes).toBe('新备注');
});
it('已经同一时刻的部分读取仍不能报告无需修改',async()=>{
 const f=fixture([event('a','15:00')]);f.mode('partial');const r=await f.turn({kind:'event_query',date,title:'项目同步'},{startTime:'15:00'});expect(r.ok).toBe(false);expect(r.reply).not.toContain('已经是');expect(f.updates).toHaveLength(0);
});
it.each([{reminderMinutes:10},{reminderMinutes:0},{reminderAtStart:true}])('显式提醒变更%o仍执行，不当成相同日程跳过',async reminder=>{
 const f=fixture([event('a','15:00')]);const result=await resolveExecutableAction({type:'update_event',target:{kind:'event_query',date,title:'项目同步'},patch:{startTime:'15:00',...reminder}},f.state,f.calendar,now);
 expect(result).toMatchObject({ok:true});if(result.ok)expect(result.noOpEvent).toBeUndefined();
});
it('相对调整仍按实际起止计算，不能当重复绝对时刻跳过',async()=>{
 const f=fixture([event('a','15:00')]);const result=await resolveExecutableAction({type:'update_event',target:{kind:'event_query',date,title:'项目同步'},patch:{},adjustment:{kind:'shift',minutes:30}},f.state,f.calendar,now);
 expect(result).toMatchObject({ok:true,action:{patch:{startTime:'15:30',endTime:'16:30'}}});if(result.ok)expect(result.noOpEvent).toBeUndefined();
});
it('秒数不同不能误报已是同一时刻',async()=>{
 const f=fixture([{...event('a','15:00'),start:date+' 15:00:30',end:date+' 16:00:30'}]);const result=await resolveExecutableAction({type:'update_event',target:{kind:'event_query',date,title:'项目同步'},patch:{startTime:'15:00'}},f.state,f.calendar,now);
 expect(result).toMatchObject({ok:true});if(result.ok)expect(result.noOpEvent).toBeUndefined();
});
