// 所有日历与提醒均为内存替身，验证未知写入只读核对且不会重放。
import {describe,it,expect} from 'vitest';
import {createControlledShadowRoute} from '../src/agent-api/controlled-shadow-route.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {createMemoryWechatReminderStore} from '../src/wechat-reminder/index.js';
import {normalizeTurnReceipts,CREATE_RECOVERY_LIMITS} from '../src/state/turn-receipts.js';
import {beginCreateReceipt} from '../src/agent-api/create-receipt.js';
import {contextEventRef} from '../src/state/business-resolution.js';

const day='2026-11-04',now='2026-11-03T08:00:00+08:00';
const draft={title:'合成核对事项',date:day,startTime:'14:00',endTime:'15:00',location:'合成地点'};
// 保留供应商实际数据，与请求返回结果独立，用于模拟写入后失联和延迟可见。
function fixture(options:{failure?:'network_error'|'invalid_response'|'throw';batch?:boolean;old?:boolean;multiple?:boolean;hidden?:boolean;crossDay?:boolean;reminder?:'start'|'off'|'explicit';readFailure?:boolean}={}){
 const first={...draft,...(options.crossDay?{startTime:'23:30',endTime:'00:30',endDate:'2026-11-05'}:{}),...(options.reminder==='start'?{reminderAtStart:true}:options.reminder==='off'?{reminderMinutes:0}:options.reminder==='explicit'?{reminderMinutes:[10,30]}:{})};
 const second={title:'第二项',date:day,startTime:'16:00',endTime:'17:00'},third={title:'未提交第三项',date:day,startTime:'18:00',endTime:'19:00'};
 const eventOf=(event:any,id:string)=>({id,title:event.title,start:`${event.date} ${event.startTime}`,end:`${event.endDate||event.date} ${event.endTime}`,location:event.location});
 let state=createShortTermStateStore(),saved:any,calls=0,reads=0,visible=!options.hidden,failRead=false,decisions=0,defaultLeads=[45];
 const events:any[]=options.old?[eventOf(first,'old')]:[];
 const reminders=createMemoryWechatReminderStore();
 const action:any=options.old?{type:'confirm_create',confirmed:true}:options.batch?{type:'create_events',events:[first,second,third]}:{type:'create_event',event:first};
 if(options.old)state.update({pending_conflict:{action:{type:'create_event',event:first},conflicts:[{existingEventId:'old',title:first.title,start:day+' 14:00'}]}});
 const calendar:any={async listEvents(){reads++;if(failRead)return {ok:false,code:'network_error',message:'合成读取失败'};return {ok:true,data:structuredClone(events.filter(event=>visible||event.id==='old'))};},async createEvent(event:any){calls++;const created=eventOf(event,'new_'+calls);events.push(created);if(options.multiple)events.push(eventOf(event,'extra_'+calls));if(options.batch&&calls===1)return {ok:true,data:created};if(options.readFailure)failRead=true;if(options.failure==='throw')throw Error('合成失联');return {ok:false,code:options.failure||'network_error',message:'合成未知'};},async updateEvent(){throw Error('不应修改');},async deleteEvent(){throw Error('不应删除');}};
 const make=()=>createControlledShadowRoute({expectedSecret:'fixture',state,calendar,wechatReminderStore:reminders,defaultWechatReminderLeadMinutes:defaultLeads,now,saveInteractionState:async()=>{saved=structuredClone(state.snapshot());},decisionClient:{decide:async()=>{decisions++;return action;},replyToTurn:async()=>{throw Error('不应调用回复模型');}}});
 let route=make();
 return {calendar,events,reminders,action,first,run:(id='same')=>route({secret:'fixture',messageId:id,text:options.old?'确认继续创建':'11月4日按明确时间创建合成事项'}),reopen(){state=createShortTermStateStore(saved);route=make();},show(){visible=true;failRead=false;},setDefaults(leads:number[]){defaultLeads=leads;route=make();},get state(){return state;},get calls(){return calls;},get decisions(){return decisions;},get reads(){return reads;}};
}

describe('创建未知结果只读恢复',()=>{
 it.each(['network_error','invalid_response','throw'] as const)('%s写入后只读查到唯一新日程',async failure=>{
  const f=fixture({failure});const result=await f.run();expect(result).toMatchObject({ok:true,calendarChanged:true,actionType:'create_recovered'});expect(result.reply).toContain('已确认创建');expect(f.calls).toBe(1);expect(f.state.snapshot().last_event?.eventId).toBe('new_1');expect(f.state.snapshot().turn_receipts?.[0]).toMatchObject({status:'complete'});expect(f.state.snapshot().turn_receipts?.[0].createRecovery).toBeUndefined();expect(await f.reminders.list()).toHaveLength(1);await f.run();expect(f.calls).toBe(1);
 });
 it('重启后0结果先保留未知，延迟可见后原消息只读恢复',async()=>{
  const f=fixture({hidden:true});expect((await f.run()).ok).toBe(false);expect(f.state.snapshot().turn_receipts?.[0].createRecovery?.items[0].attempted).toBe(true);f.reopen();expect((await f.run()).ok).toBe(false);expect(f.calls).toBe(1);f.show();expect((await f.run()).ok).toBe(true);expect(f.calls).toBe(1);expect(f.decisions).toBe(1);
 });
 it('同名旧事件必须排除，冲突确认仍只认唯一新ID',async()=>{const f=fixture({old:true});expect((await f.run()).ok).toBe(true);expect(f.state.snapshot().last_event?.eventId).toBe('new_1');expect(f.events).toHaveLength(2);expect(f.calls).toBe(1);});
 it.each([{multiple:true},{readFailure:true}])('歧义或读取失败保留未知不重发：%j',async options=>{const f=fixture(options);expect((await f.run()).ok).toBe(false);f.reopen();expect((await f.run()).ok).toBe(false);expect(f.state.snapshot().turn_receipts?.[0].status).toBe('uncertain');expect(f.calls).toBe(1);expect(await f.reminders.list()).toHaveLength(0);});
 it('批量只核对已尝试项，保留明确成功项且不补写后项',async()=>{const f=fixture({batch:true});const result=await f.run();expect(result.ok).toBe(false);expect(result.reply).toContain('1项当时没有提交');expect(f.calls).toBe(2);expect(f.events).toHaveLength(2);expect(await f.reminders.list()).toHaveLength(2);expect(f.state.snapshot().recent_event_items).toHaveLength(2);await f.run();expect(f.calls).toBe(2);});
 it.each(['start','off','explicit'] as const)('跨日恢复保留提醒来源%s',async reminder=>{const f=fixture({crossDay:true,reminder});const result=await f.run();expect(result.ok).toBe(true);expect(result.reply).toContain('2026-11-05 00:30');const jobs=await f.reminders.list();if(reminder==='off')expect(jobs).toHaveLength(0);else if(reminder==='start')expect(jobs).toMatchObject([{leadMinutes:0,leadSource:'at_start'}]);else expect(jobs.map(item=>item.leadMinutes).sort((a,b)=>a-b)).toEqual([10,30]);});
 it('读取明确标记不完整时不能把唯一匹配当确认',async()=>{const f=fixture({hidden:true});await f.run();f.show();f.calendar.listEvents=async()=>({ok:true,data:f.events,complete:false});expect((await f.run()).ok).toBe(false);expect(f.state.snapshot().turn_receipts?.[0].status).toBe('uncertain');expect(f.calls).toBe(1);});
 it('提醒保存失败仍保留已查到的事实并给业务警告',async()=>{const f=fixture();f.reminders.addMany=async()=>{throw Error('合成私密异常');};const result=await f.run();expect(result.ok).toBe(true);expect(result.reply).toContain('微信提醒同步失败');expect(result.reply).not.toContain('合成私密异常');expect(f.state.snapshot().last_event?.eventId).toBe('new_1');expect(f.state.snapshot().turn_receipts?.[0].status).toBe('complete');expect(f.calls).toBe(1);});
 it('重启后默认提前量变化也沿用冻结默认值且不伪装显式来源',async()=>{const f=fixture({hidden:true});await f.run();f.reopen();f.setDefaults([5]);f.show();expect((await f.run()).ok).toBe(true);const jobs=await f.reminders.list();expect(jobs).toMatchObject([{leadMinutes:45}]);expect(jobs[0].leadSource).toBeUndefined();});
 it('地点不匹配不能恢复',async()=>{const f=fixture({hidden:true});await f.run();f.events[0].location='不同地点';f.show();expect((await f.run()).ok).toBe(false);expect(f.calls).toBe(1);});
 it('旧未知回执没有创建意图时不能猜',async()=>{const f=fixture({hidden:true});await f.run();const receipts=f.state.snapshot().turn_receipts!.map(({createRecovery,...item})=>item);f.state.update({turn_receipts:receipts});f.show();expect((await f.run()).ok).toBe(false);expect(f.calls).toBe(1);});
 it('写前记录超过预算先停止，旧JSON正常兼容，坏意图保留防重放',async()=>{
  const state=createShortTermStateStore();for(let i=0;i<CREATE_RECOVERY_LIMITS.pending;i++){expect((await beginCreateReceipt({state,messageId:'m'+i,now},{action:{type:'create_event',event:draft},baselineIds:[]})).ok).toBe(true);}
  expect((await beginCreateReceipt({state,messageId:'overflow',now},{action:{type:'create_event',event:draft},baselineIds:[]})).ok).toBe(false);
  const base={id:'old',messageId:'old',status:'uncertain',completedCount:0,operationCount:1,createdAt:now};expect(normalizeTurnReceipts([base])).toEqual({receipts:[base],partial:false});expect(normalizeTurnReceipts([{...base,createRecovery:{items:'bad'}}])).toEqual({receipts:[base],partial:true});
 });
});

// 修改替身把相对动作实际落地后返回未知，后续只能按冻结绝对时间核对。
function relativeFixture(hidden=false){
 let state=createShortTermStateStore({last_event:{eventId:'relative',title:'跨日调整',date:day,startTime:'23:30'}}),saved:any,updates=0,visible=!hidden;
 const events:any[]=[{id:'relative',title:'跨日调整',start:day+' 23:30',end:'2026-11-05 00:30'}];const reminders=createMemoryWechatReminderStore();
 const action:any={type:'update_event',target:{kind:'context_event',ref:contextEventRef('relative')},patch:{reminderMinutes:[10]},adjustment:{kind:'shift',minutes:30}};
 const calendar:any={async listEvents(){return {ok:true,data:visible?structuredClone(events):[]};},async updateEvent(input:any){updates++;events[0]={...events[0],start:input.patch.date+' '+input.patch.startTime,end:input.patch.endDate+' '+input.patch.endTime};visible=!hidden;return {ok:false,code:'network_error',message:'合成未知'};},async createEvent(){throw Error('不应创建');},async deleteEvent(){throw Error('不应删除');}};
 const make=()=>createControlledShadowRoute({expectedSecret:'fixture',state,calendar,wechatReminderStore:reminders,now,saveInteractionState:async()=>{saved=structuredClone(state.snapshot());},decisionClient:{decide:async()=>action}});let route=make();
 return {events,reminders,get state(){return state;},get updates(){return updates;},async run(id='relative1'){return route({secret:'fixture',messageId:id,text:'把跨日调整整场推迟30分钟，提前10分钟提醒'});},hideAfterWrite(){visible=true;},show(){visible=true;},reopen(){state=createShortTermStateStore(saved);route=make();}};
}
describe('相对时间修改只读核对',()=>{
 it('网络未知后查到绝对结果，保留跨日与提醒，不再叠加',async()=>{const f=relativeFixture();const result=await f.run();expect(result.ok).toBe(true);expect(result.reply).toContain('2026-11-05 00:00');expect(f.updates).toBe(1);expect(f.state.snapshot().pending_resolution).toBeUndefined();expect(await f.reminders.list()).toMatchObject([{start:'2026-11-05 00:00',leadMinutes:10,leadSource:'explicit'}]);});
 it('重启后冻结期望能恢复，新消息不再次执行同一相对动作',async()=>{const f=relativeFixture(true);f.hideAfterWrite();expect((await f.run()).ok).toBe(false);expect(f.state.snapshot().pending_resolution?.expected?.event.start).toBe('2026-11-05 00:00');f.reopen();f.show();const result=await f.run('relative2');expect(result.reply).toContain('没有再次');expect(f.updates).toBe(1);expect(f.state.snapshot().pending_resolution).toBeUndefined();});
 it('实际时间不一致时保留未知与期望，不套用第二次平移',async()=>{const f=relativeFixture(true);f.hideAfterWrite();await f.run();f.events[0].start='2026-11-05 01:00';f.events[0].end='2026-11-05 02:00';f.reopen();f.show();await f.run('relative3');expect(f.state.snapshot().pending_resolution?.status).toBe('uncertain');expect(f.updates).toBe(1);expect(await f.reminders.list()).toHaveLength(0);});
});
