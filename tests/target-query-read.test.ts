// 日程目标必须经过真实读取；所有候选、权限和读失败都由内存替身提供。
import {describe,it,expect} from 'vitest';
import {handleCalendarAgentRequest} from '../src/agent-api/index.js';
import {findEventsByStructuredQuery} from '../src/agent-api/event-query.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {contextEventRef} from '../src/state/business-resolution.js';
import {resolvePendingDelete} from '../src/agent-api/delete-flow.js';
const now='2026-05-03T09:00:00+08:00';
// 按请求范围返回实际内存事实，记录读取与修改，禁止创建或删除。
function fixture(events:any[],initial:any={}){
 const reads:any[]=[],updates:any[]=[],state=createShortTermStateStore(initial);
 const calendar:any={async listEvents(query:any){reads.push(structuredClone(query));const start=query.date||query.range?.startDate,end=query.date||query.range?.endDate;return {ok:true,data:structuredClone(events.filter(event=>event.start.slice(0,10)>=start&&event.start.slice(0,10)<=end))};},async updateEvent(input:any){updates.push(structuredClone(input));const event=events.find(event=>event.id===input.eventId);if(event.readonly)return {ok:false,code:'api_error',message:'这场日程来自只读日历，没有修改权限。'};if(input.patch.startTime)event.start=input.patch.date+' '+input.patch.startTime;if(input.patch.endTime)event.end=(input.patch.endDate||input.patch.date)+' '+input.patch.endTime;if(input.patch.notes!==undefined)event.notes=input.patch.notes;return {ok:true,data:structuredClone(event)};},async createEvent(){throw Error('不应创建');},async deleteEvent(){throw Error('不应直接删除');}};
 let index=0;
 const turn=(action:any,text='修改指定日程')=>handleCalendarAgentRequest({text,messageId:'target_query_'+(++index),state,calendar,now,timezone:'Asia/Shanghai',decisionClient:{decide:async()=>action}});
 return {reads,updates,state,calendar,turn};
}
// 固定标题与日期，避免测试器替模型猜词或补自然语言时间。
function event(id:string,title:string,date='2026-05-04',start='10:00'){return {id,title,start:date+' '+start,end:date+' '+(start==='10:00'?'11:00':'12:00')};}

describe('无日期目标必须有界读取',()=>{
 it.each(['只读订阅会','外部路演','投委会'])('只有标题%s也读取实际日历并保留只读权限拒绝',async title=>{
  const f=fixture([{...event('readonly',title),readonly:true}]);const result=await f.turn({type:'update_event',target:{kind:'event_query',title},patch:{startTime:'18:00',notes:'合成备注'}});
  expect(result.ok).toBe(false);expect(result.reply).toContain('只读');expect(f.reads[0]).toEqual({range:{startDate:'2026-05-03',endDate:'2026-06-02'}});expect(f.updates).toHaveLength(1);expect(f.updates[0]).toMatchObject({eventId:'readonly',patch:{date:'2026-05-04',startTime:'18:00',endTime:'19:00'}});
 });
 it('同名跨日候选先读取并消歧，选定后才修改实际ID',async()=>{
  const f=fixture([event('a','项目会'),event('b','项目会','2026-05-05')]);const first=await f.turn({type:'update_event',target:{kind:'event_query',title:'项目会'},patch:{startTime:'15:00'}});
  expect(first.ok).toBe(true);expect(f.updates).toHaveLength(0);expect(f.state.snapshot().pending_resolution?.candidates.map(item=>item.eventId)).toEqual(['a','b']);
  const selected=await f.turn({type:'update_event',target:{kind:'context_event',ref:contextEventRef('b')},patch:{startTime:'15:00'}});
  expect(selected.ok).toBe(true);expect(f.updates).toHaveLength(1);expect(f.updates[0]).toMatchObject({eventId:'b',patch:{date:'2026-05-05',startTime:'15:00',endTime:'16:00'}});
 });
 it('明确日期和宽标题直接读取候选，不要求用户先知道原名称',async()=>{
  const f=fixture([event('a','和产品同学开会'),event('b','内部开会','2026-05-04','11:00')]);const result=await f.turn({type:'update_event',target:{kind:'event_query',date:'2026-05-04',title:'会'},patch:{startTime:'15:00',notes:'R14'}});
  expect(result.ok).toBe(true);expect(f.reads).toEqual([{date:'2026-05-04'}]);expect(f.updates).toHaveLength(0);expect(f.state.snapshot().pending_resolution?.candidates).toHaveLength(2);
 });
 it('上下文只提供日期，已经删除的旧事实不能作为修改目标',async()=>{
  const f=fixture([],{last_event:{eventId:'gone',title:'旧会面',date:'2026-04-29',startTime:'10:00'}});const result=await f.turn({type:'update_event',target:{kind:'event_query',title:'旧会面'},patch:{startTime:'15:00'}});
  expect(result.ok).toBe(false);expect(f.reads).toEqual([{range:{startDate:'2026-04-29',endDate:'2026-04-29'}}]);expect(result.reply).toContain('2026-04-29');expect(result.reply).toContain('这段范围');expect(f.updates).toHaveLength(0);
 });
 it('空结果只说明本次读取范围，不声称所有日期都没有日程',async()=>{
  const f=fixture([]);const result=await findEventsByStructuredQuery({kind:'event_query',title:'未来会议'},f.state,f.calendar,{now});
  expect(result).toMatchObject({ok:true,events:[],coverage:{range:{startDate:'2026-05-03',endDate:'2026-06-02'},complete:true,source:'upcoming'}});if(result.ok)expect(result.emptyMessage).toContain('在这段范围内没有找到匹配项');expect(f.reads).toHaveLength(1);
 });
 it.each(['failed','throw','partial','invalid'] as const)('读取%s时不能把未知当作没有目标，也不隐式重试',async mode=>{
  const f=fixture([]);f.calendar.listEvents=async(query:any)=>{f.reads.push(query);if(mode==='throw')throw Error('合成读取失败');if(mode==='failed')return {ok:false,code:'network_error',message:'暂时无法读取日历。'};if(mode==='partial')return {ok:true,data:[],partial:true};return {ok:true,data:[{title:'无编号'}]};};
  const result=await f.turn({type:'update_event',target:{kind:'event_query',title:'目标'},patch:{startTime:'18:00'}});expect(result.ok).toBe(false);expect(result.reply).not.toContain('没有找到匹配');expect(f.reads).toHaveLength(1);expect(f.updates).toHaveLength(0);
 });
 it('共享删除查询沿用业务时钟并保留跨日期选择与确认',async()=>{
  const f=fixture([event('a','项目会'),event('b','项目会','2026-05-05')]);const pending=await resolvePendingDelete({type:'request_delete_event',target:{kind:'event_query',title:'项目会'}},f.state,f.calendar,{now,timezone:'Asia/Shanghai'});
  expect(pending).toMatchObject({ok:true,pendingDelete:{eventIds:['a','b'],requireSelection:true}});expect(f.reads[0]).toEqual({range:{startDate:'2026-05-03',endDate:'2026-06-02'}});expect(f.updates).toHaveLength(0);
 });
 it('按明确业务时区决定当天，显式日期始终优先',async()=>{
  const f=fixture([]);await findEventsByStructuredQuery({kind:'event_query',title:'目标'},f.state,f.calendar,{now:'2026-05-03T01:00:00Z',timezone:'America/New_York'});expect(f.reads[0].range.startDate).toBe('2026-05-02');await findEventsByStructuredQuery({kind:'event_query',title:'目标',date:'2026-04-28'},f.state,f.calendar,{now});expect(f.reads[1]).toEqual({date:'2026-04-28'});
 });
});
