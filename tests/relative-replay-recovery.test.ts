// 重启后的同编号相对修改只读核对，模型、日历和提醒都使用合成内存替身。
import {describe,it,expect} from 'vitest';
import {createControlledShadowRoute} from '../src/agent-api/controlled-shadow-route.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {createMemoryWechatReminderStore} from '../src/wechat-reminder/index.js';
import {createHash} from "node:crypto";
import {canRecoverRelativeReplay,trackRelativeUpdateReceipt} from '../src/agent-api/update-recovery.js';
import {MAX_TURN_RECEIPTS} from '../src/state/turn-receipts.js';
const now='2026-11-03T08:00:00+08:00',day='2026-11-04',messageId='synthetic-relative-stable';
// 原修改实际落地后隐藏读取，保存完整快照并重新实例化入口，复现生产增强题。
async function fixture(failure:'network_error'|'invalid_response'|'throw'='network_error'){
 const events:any[]=[{id:'synthetic-event',title:'合成验收评审',start:day+' 15:00',end:day+' 15:30'}];
 let state=createShortTermStateStore({last_event:{eventId:events[0].id,title:events[0].title,date:day,startTime:'15:00'}}),saved:any,atWrite:any,updates=0,reads=0,decisions=0,visible=true,readMode='normal';
 const reminders=createMemoryWechatReminderStore();
 const calendar:any={async listEvents(){reads++;if(readMode==='failed')return {ok:false,code:'network_error',message:'合成读取失败'};if(readMode==='throw')throw Error('合成读取异常');return {ok:true,data:visible?structuredClone(readMode==='duplicate'?[events[0],events[0]]:events):[]};},async updateEvent(input:any){atWrite=structuredClone(state.snapshot().turn_receipts);updates++;events[0].start=input.patch.date+' '+input.patch.startTime;events[0].end=(input.patch.endDate||input.patch.date)+' '+input.patch.endTime;visible=false;if(failure==='throw')throw Error('合成写后失联');return {ok:false,code:failure,message:'合成写后失联'};},async createEvent(){throw Error('不应创建');},async deleteEvent(){throw Error('不应删除');}};
 const relativeAction:any={type:'update_event',target:{kind:'last_event',eventId:events[0].id},patch:{reminderMinutes:[10]},adjustment:{kind:'shift',minutes:30}};let action=relativeAction;
 const make=()=>createControlledShadowRoute({expectedSecret:'fixture',state,calendar,wechatReminderStore:reminders,now,saveInteractionState:async()=>{saved=structuredClone(state.snapshot());},decisionClient:{decide:async()=>{decisions++;return action;}}});let route=make();
 const request={secret:'fixture',messageId,text:'把刚才验收评审那场整场推迟半小时，用时不变。'};
 expect((await route(request)).ok).toBe(false);expect(updates).toBe(1);expect(state.snapshot().pending_resolution?.status).toBe('uncertain');
 return {events,reminders,calendar,get atWrite(){return atWrite;},get state(){return state;},get decisions(){return decisions;},get updates(){return updates;},get reads(){return reads;},show(){visible=true;},setReadMode(mode:string){readMode=mode;},reopen(){state=createShortTermStateStore(saved);route=make();},run(){action=relativeAction;return route(request);},query(){action={type:'list_events',date:day};return route({secret:'fixture',messageId:'synthetic-new-query',text:'只查明天的实际安排，不要再改。'});}};
}

describe('相对修改同消息重投',()=>{
 it.each(['hidden','failed','throw','duplicate'])('%s结果仍未知时只读一次，不重调模型或把隐藏结果说成空日历',async mode=>{
  const f=await fixture();f.reopen();if(mode!=='hidden'){f.show();f.setReadMode(mode);}const decisions=f.decisions,reads=f.reads;
  const result=await f.run();expect(result.ok).toBe(false);expect(result.reply).toContain('还无法确认');expect(result.reply).not.toContain('没有已记录');expect(f.decisions).toBe(decisions);expect(f.reads).toBe(reads+1);expect(f.updates).toBe(1);expect(f.state.snapshot().pending_resolution?.status).toBe('uncertain');expect(f.state.snapshot().turn_receipts?.some(receipt=>receipt.id.startsWith('update-recovery:')&&receipt.status==='uncertain')).toBe(true);
 });
 it('重启后同消息查到实际结果，保存完成回执，再重启仍不调模型或平移',async()=>{
  const f=await fixture();f.reopen();f.show();const decisions=f.decisions;
  const result=await f.run();expect(result.ok).toBe(true);expect(result.reply).toContain(day+' 15:30');expect(f.decisions).toBe(decisions);expect(f.updates).toBe(1);expect(f.state.snapshot().pending_resolution).toBeUndefined();expect(f.state.snapshot().turn_receipts?.[0].status).toBe('complete');expect(await f.reminders.list()).toMatchObject([{eventId:'synthetic-event',start:day+' 15:30',leadMinutes:10,leadSource:'explicit'}]);f.reopen();const reads=f.reads;expect((await f.run()).ok).toBe(false);expect(f.decisions).toBe(decisions);expect(f.reads).toBe(reads);expect(f.updates).toBe(1);
 });
 it('同消息未查明后，新查询可以恢复；完成回执继续保护原消息',async()=>{
  const f=await fixture();f.reopen();await f.run();f.reopen();f.show();expect((await f.query()).ok).toBe(true);expect(f.state.snapshot().pending_resolution).toBeUndefined();expect(f.state.snapshot().turn_receipts?.[0].status).toBe('complete');const decisions=f.decisions;f.reopen();await f.run();expect(f.decisions).toBe(decisions);expect(f.updates).toBe(1);
 });
 it('两份排队重投仍只读取，不叠加相对修改',async()=>{
  const f=await fixture();f.reopen();const decisions=f.decisions;const result=await Promise.all([f.run(),f.run()]);expect(result.every(reply=>reply.ok===false)).toBe(true);expect(f.decisions).toBe(decisions);expect(f.updates).toBe(1);expect(f.state.snapshot().turn_receipts).toHaveLength(1);
 });
 it('首次修改的回执预算用满时先停止，不调用日历或丢旧未知记录',async()=>{
  const f=await fixture();f.state.update({turn_receipts:Array.from({length:MAX_TURN_RECEIPTS},(_,index)=>({id:'existing:'+index,messageId:'existing-message:'+index,status:'uncertain' as const,createdAt:now,completedCount:0,operationCount:1}))});const before=f.updates;
  const calendar=trackRelativeUpdateReceipt({state:f.state,calendar:f.calendar,messageId:'new-relative',now},f.calendar);
  expect((await calendar.updateEvent({eventId:'synthetic-event',patch:{date:day,startTime:'16:00',endTime:'16:30'}})).ok).toBe(false);expect(f.updates).toBe(before);expect(f.state.snapshot().turn_receipts).toHaveLength(MAX_TURN_RECEIPTS);expect(f.state.snapshot().pending_resolution?.status).toBe('uncertain');
 });
 it.each(['network_error','invalid_response','throw'] as const)('首次%s后直接新查询恢复，再重启原消息仍不叠加',async failure=>{
  const f=await fixture(failure),key=createHash('sha256').update(messageId).digest('hex');expect(f.atWrite).toMatchObject([{messageId:key,status:'executing'}]);expect(f.state.snapshot().turn_receipts?.[0]).toMatchObject({messageId:key,status:'uncertain'});
  f.reopen();f.show();expect((await f.query()).ok).toBe(true);expect(f.state.snapshot().pending_resolution).toBeUndefined();expect(f.state.snapshot().turn_receipts?.[0]).toMatchObject({messageId:key,status:'complete'});const decisions=f.decisions;f.reopen();await f.run();expect(f.decisions).toBe(decisions);expect(f.updates).toBe(1);expect(f.events[0]).toMatchObject({start:day+' 15:30',end:day+' 16:00'});
 });
 it('另一场旧changed消息不能认领当前未知修改',async()=>{
  const f=await fixture();const snapshot=f.state.snapshot();f.state.update({conversation_context:{...snapshot.conversation_context!,turns:[...(snapshot.conversation_context?.turns||[]),{id:'unrelated-old',text:'旧另一场改时',actionType:'update_event',status:'changed',facts:[{id:'other',title:'另一场',start:day+' 09:00',end:day+' 09:30'}]}]}});expect(canRecoverRelativeReplay(f.state.snapshot(),'unrelated-old')).toBe(false);expect(canRecoverRelativeReplay(f.state.snapshot(),messageId)).toBe(true);
 });
 it('旧记录缺少冻结期望时不猜目标，也不把其它消息当原重投',async()=>{
  const f=await fixture();expect(canRecoverRelativeReplay(f.state.snapshot(),'different-message')).toBe(false);const pending=f.state.snapshot().pending_resolution!;const {expected,...legacy}=pending;f.state.update({pending_resolution:legacy});expect(canRecoverRelativeReplay(f.state.snapshot(),messageId)).toBe(false);
 });
});
