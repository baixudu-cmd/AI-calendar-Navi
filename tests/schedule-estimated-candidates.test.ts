// 未知用时的多候选经真实工具校验与服务执行；使用脚本化模型和内存日历，不调用网络或微信。
import {describe,it,expect} from 'vitest';
import {handleCalendarAgentRequest} from '../src/agent-api/index.js';
import {createModelDecisionClient} from '../src/decision/model/client.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {createMemorySeedLiteStore,type SeedLiteItem} from '../src/seed-lite/index.js';
import {validateToolCall,toolCallToCalendarAction} from '../src/tool-contract/index.js';
import {normalizeDecision} from '../src/contract/index.js';

const date='2026-05-04',now='2026-05-03T09:00:00+08:00';

// 日历保留真实忙碌段与每次写入事实，只有用户选定候选后才允许新增。
function fixture(seeds:SeedLiteItem[]=[]){
 let state=createShortTermStateStore(),sequence=0;
 const seedStore=createMemorySeedLiteStore(seeds),writes:any[]=[],events:any[]=[{id:'lunch',title:'午餐',start:date+' 12:00',end:date+' 13:00'},{id:'busy',title:'已有会',start:date+' 15:00',end:date+' 16:00'}];
 const calendar={async listEvents(){return {ok:true as const,data:structuredClone(events)};},async createEvent(event:any){writes.push(structuredClone(event));const result={id:'created-'+writes.length,title:event.title,start:event.date+' '+event.startTime,end:(event.endDate||event.date)+' '+event.endTime,notes:event.notes};events.push(result);return {ok:true as const,data:structuredClone(result)};},async updateEvent(){throw Error('本组不允许修改');},async deleteEvent(){throw Error('本组不允许删除');}};
 // 每轮仍通过生产模型适配器的工具合同，不直接向排程器塞入字段。
 const turn=async(text:string,call:unknown)=>{const model=createModelDecisionClient({model:'scripted-only',transport:async()=>({content:JSON.stringify(call)})});return handleCalendarAgentRequest({text,requestId:'estimate-'+(++sequence),messageId:'estimate-'+sequence,state,seedStore,calendar,now,timezone:'Asia/Shanghai',saveInteractionState:async()=>{},decisionClient:{decide:model.decide}});};
 return {get state(){return state;},seedStore,writes,events,turn,reopen(){state=createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot())));}};
}

// 模型提出的估算显式标注true，备注独立保存，不混入事项标题。
function proposal(title:string,minutes?:number,notes='R-estimated'){return {toolName:'calendar.propose_schedule',arguments:{date,optionCount:3,items:[{title,...(minutes!==undefined?{durationMinutes:minutes}:{}),durationEstimated:true,notes}]}};}

describe('明确要三个候选时支持估算用时',()=>{
 it.each([{title:'整理发票',minutes:60,notes:'R25'},{title:'健身',minutes:45,notes:'R55'},{title:'核合同',minutes:30,notes:'R85'}])('给$title三个估算候选，数字3只写实际第三段',async({title,minutes,notes})=>{
  const f=fixture();const result=await f.turn(`明天找个空档${title}，给我三个候选，备注 ${notes}`,proposal(title,minutes,notes));
  expect(result).toMatchObject({ok:true,actionType:'propose_schedule'});expect(f.writes).toEqual([]);expect(result.reply).toContain('共 3 个候选');expect(result.reply).toContain(`暂按${minutes}分钟估计`);
  const pending=f.state.snapshot().pending_schedule!;expect(pending.options).toHaveLength(3);expect(new Set(pending.options.map(o=>o.items[0].startTime)).size).toBe(3);
  for(const option of pending.options){const item=option.items[0];expect(item).toMatchObject({title,date,durationMinutes:minutes,notes});expect(item.reasonCodes).toContain('duration_estimated');expect(item.reasonCodes).not.toContain('duration_explicit');expect(item.title).not.toContain(notes);}
  const third=structuredClone(pending.options[2].items[0]);f.reopen();
  const selected=await f.turn('3',{toolName:'calendar.confirm_schedule',arguments:{confirmed:true,optionNumber:3}});
  expect(selected).toMatchObject({ok:true,calendarChanged:true});expect(f.writes).toHaveLength(1);expect(f.writes[0]).toMatchObject({title,date:third.date,startTime:third.startTime,endTime:third.endTime,notes});
  expect(f.events.at(-1)).toMatchObject({title,start:third.date+' '+third.startTime,end:(third.endDate||third.date)+' '+third.endTime,notes});expect(f.state.snapshot().pending_schedule).toBeUndefined();expect(f.events.filter(e=>['lunch','busy'].includes(e.id))).toHaveLength(2);
 });
 it('缺省用时仍沿用已有60分钟默认，不能把30分钟扫描步长当默认用时',async()=>{
  const f=fixture(),result=await f.turn('明天整理资料，给我三个候选',proposal('整理资料'));
  expect(result.ok).toBe(true);expect(result.reply).toContain('60分钟估计');expect(f.state.snapshot().pending_schedule!.options.every(o=>o.items[0].durationMinutes===60)).toBe(true);expect(f.writes).toEqual([]);
 });
 it('重启后再次看候选仍保留估算来源和原来的三个时间段',async()=>{
  const f=fixture();await f.turn('明天核对资料，给我三个候选',proposal('核对资料',45));const before=f.state.snapshot().pending_schedule;f.reopen();
  const result=await f.turn('再看看刚才的候选',{toolName:'calendar.propose_schedule',arguments:{contextRef:'pending_schedule',items:[]}});
  expect(result.ok).toBe(true);expect(result.reply).toContain('45分钟估计');expect(f.state.snapshot().pending_schedule).toEqual(before);expect(f.writes).toEqual([]);
 });
 it('来源已有明确30分钟时，模型估计60分钟不能覆盖真实已知用时',async()=>{
  const seed={seedId:'seed_known',title:'整理资料',targetDate:date,durationMinutes:30},f=fixture([seed]);const call=proposal(seed.title,60);Object.assign(call.arguments.items[0],{sourceIds:[seed.seedId]});
  const result=await f.turn('给这条待办三个候选',call);expect(result.ok).toBe(true);expect(result.reply).not.toContain('估计');expect(f.state.snapshot().pending_schedule!.options.every(o=>o.items[0].durationMinutes===30&&o.items[0].reasonCodes?.includes('duration_known'))).toBe(true);expect((await f.seedStore.list())[0]).toEqual(seed);expect(f.writes).toEqual([]);
 });
 it('本轮明确45分钟不应被标成估算',async()=>{
  const f=fixture(),call=proposal('核合同',45);call.arguments.items[0].durationEstimated=false;
  const result=await f.turn('明天用45分钟核合同，给我三个候选',call);expect(result.ok).toBe(true);expect(result.reply).not.toContain('估计');expect(f.state.snapshot().pending_schedule!.options.every(o=>o.items[0].reasonCodes?.includes('duration_explicit'))).toBe(true);expect(f.writes).toEqual([]);
 });
 it.each(['true',1,null])('非布尔估算标记%j不能静默变成已知用时',value=>{
  const call=proposal('读材料',60);Object.assign(call.arguments.items[0],{durationEstimated:value});expect(validateToolCall(call).ok).toBe(false);
  const internal=normalizeDecision({type:'propose_schedule',...call.arguments});expect(internal.ok&&internal.action.type==='clarify').toBe(true);
 });
 it('估算标记经过工具适配及内部合同后仍存在',()=>{
  const checked=validateToolCall(proposal('整理发票',60));expect(checked.ok).toBe(true);if(!checked.ok)return;
  expect(normalizeDecision(toolCallToCalendarAction(checked.call))).toMatchObject({ok:true,action:{type:'propose_schedule',optionCount:3,items:[{title:'整理发票',durationMinutes:60,durationEstimated:true,notes:'R-estimated'}]}});
 });
});
