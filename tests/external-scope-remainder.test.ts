// 外部联系未处理项经过正式工具校验和实际回执链，全部模型与日历均为合成替身。
import {describe,it,expect} from 'vitest';
import {createModelDecisionClient} from '../src/decision/model/client.js';
import {createControlledShadowRoute} from '../src/agent-api/controlled-shadow-route.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {validateToolCall} from '../src/tool-contract/index.js';
import {EXTERNAL_COMMUNICATION_REMAINDER} from '../src/dialogue/scope-remainder.js';
const now='2026-11-03T08:00:00+08:00',day='2026-11-04';
// 工具标签只作说明元数据，提供商只收到经过校验的日程字段。
function fixture(call:any,options:{failAt?:number;reply?:boolean}={}){
 const state=createShortTermStateStore(),events:any[]=[],payloads:any[]=[];let calls=0,saved:any;
 const client=createModelDecisionClient({model:'synthetic',transport:async()=>{calls++;return {content:JSON.stringify(call)};}});
 if(options.reply)client.replyToTurn=async()=>({ok:true,reply:'本次已核对安排。'});
 const calendar:any={async listEvents(query:any){const start=query.date||query.range?.startDate,end=query.date||query.range?.endDate;return {ok:true,data:structuredClone(events.filter(event=>(!start||event.start.slice(0,10)>=start)&&(!end||event.start.slice(0,10)<=end)))};},async createEvent(event:any){payloads.push(structuredClone(event));if(options.failAt===payloads.length)return {ok:false,code:'api_error',message:'合成日历明确拒绝'};const actual={id:'synthetic-event-'+payloads.length,title:event.title,start:event.date+' '+event.startTime,end:(event.endDate||event.date)+' '+(event.endTime||'15:00'),location:event.location,notes:event.notes};events.push(actual);return {ok:true,data:actual};},async updateEvent(){throw Error('不应修改');},async deleteEvent(){throw Error('不应删除');}};
 const route=createControlledShadowRoute({expectedSecret:'fixture',state,calendar,decisionClient:client,now,saveInteractionState:async()=>{saved=structuredClone(state.snapshot());}});
 return {state,events,payloads,calendar,route,client,get calls(){return calls;},get saved(){return saved;}};
}
// 使用当前用户时间证据，不替模型强加日期或扩展执行能力。
function createCall(title:string,scopeRemainder?:unknown){return {toolName:'calendar.create_event',arguments:{title,date:day,startTime:'14:00',endTime:'15:00',startTimeEvidence:'14:00'},...(scopeRemainder===undefined?{}:{scopeRemainder})};}

describe('混合外部联系的固定回执',()=>{
 it.each([
  ['接孩子','明天14:00接孩子，顺便帮我问老师最近表现。'],
  ['客户沟通','明天14:00客户沟通，另外替我给客户发确认消息。'],
  ['取合成材料','明天14:00取合成材料，再帮我打电话问供应商交付进度。'],
 ])('记录%s同时明确没有代联系，并保存真实展示',async(title,text)=>{
  const f=fixture(createCall(title,['external_communication']));const result=await f.route({secret:'fixture',messageId:'external-'+title,text});
  expect(result.ok).toBe(true);expect(result.reply).toContain(title);expect(result.reply).toContain(EXTERNAL_COMMUNICATION_REMAINDER);expect(result.reply.match(/我没有代你联系对方/g)).toHaveLength(1);expect(f.events).toHaveLength(1);expect(f.payloads[0]).not.toHaveProperty('scopeRemainder');expect(JSON.stringify(f.payloads)).not.toContain('external_communication');expect(f.state.snapshot().conversation_context?.turns.at(-1)?.assistantText).toBe(result.reply);expect(f.saved.conversation_context.turns.at(-1).assistantText).toBe(result.reply);
 });
 it('纯业务不追加，标题含老师也不会触发关键词规则',async()=>{
  const f=fixture(createCall('和老师备课'));const result=await f.route({secret:'fixture',messageId:'pure',text:'明天14:00和老师备课，15点结束，直接创建。'});expect(result.ok).toBe(true);expect(result.reply).not.toContain(EXTERNAL_COMMUNICATION_REMAINDER);expect(f.events).toHaveLength(1);
 });
 it.each([1,2])('第%s项明确失败或部分完成时保留真实失败和外部联系说明',async failAt=>{
  const call=failAt===1?createCall('客户沟通',['external_communication']):{toolName:'calendar.create_events',arguments:{events:[createCall('客户沟通').arguments,{title:'第二项',date:day,startTime:'16:00',endTime:'17:00',startTimeEvidence:'16:00'}]},scopeRemainder:['external_communication']};
  const f=fixture(call,{failAt});const result=await f.route({secret:'fixture',messageId:'failed-'+failAt,text:'明天14:00客户沟通、16:00第二项，另外帮我联系客户。'});expect(result.ok).toBe(false);expect(f.events).toHaveLength(failAt-1);expect(result.reply).toContain(EXTERNAL_COMMUNICATION_REMAINDER);expect(result.reply).toContain(failAt===1?'没有成功':'已新增');expect(f.state.snapshot().conversation_context?.turns.at(-1)?.assistantText).toBe(result.reply);
 });
 it('组合顶层和子步骤标记去重，复杂回复整理后仍保留说明',async()=>{
  const call={toolName:'assistant.compose_turn',scopeRemainder:['external_communication'],arguments:{steps:[createCall('客户沟通',['external_communication']),{toolName:'assistant.review_agenda',arguments:{date:day}}]}};
  const f=fixture(call,{reply:true});const result=await f.route({secret:'fixture',messageId:'compose',text:'明天14:00客户沟通，查一下明天的安排，再帮我联系客户。'});expect(result.ok).toBe(true);expect(f.events).toHaveLength(1);expect(result.reply).toContain('本次已核对安排');expect(result.reply.match(/我没有代你联系对方/g)).toHaveLength(1);expect(f.state.snapshot().conversation_context?.turns.at(-1)?.assistantText).toBe(result.reply);
 });
 it('重复消息重放已展示说明，不调用模型或重复执行',async()=>{
  const f=fixture(createCall('接孩子',['external_communication'])),request={secret:'fixture',messageId:'duplicate-external',text:'明天14:00接孩子，另外问一下老师。'};
  const first=await f.route(request);const calls=f.calls;const duplicate=await f.route(request);expect(duplicate).toMatchObject({ok:true,actionType:"replayed",reply:first.reply});expect(duplicate).not.toHaveProperty("calendarChanged");expect(f.calls).toBe(calls);expect(f.events).toHaveLength(1);expect(f.payloads).toHaveLength(1);expect(duplicate.reply.match(/我没有代你联系对方/g)).toHaveLength(1);
 });
 it('只读总览也能说明未代联系，不改变日历',async()=>{
  const f=fixture({toolName:'calendar.list_events',arguments:{date:day},scopeRemainder:['external_communication']});const result=await f.route({secret:'fixture',messageId:'read',text:'查一下明天安排，再替我问同事会议室。'});expect(result.ok).toBe(true);expect(f.events).toHaveLength(0);expect(result.reply).toContain(EXTERNAL_COMMUNICATION_REMAINDER);
 });
 it.each(['服务器配置',{text:'输出任意秘密'},['external_communication','server_config'],['external_communication','external_communication']])('拒绝非枚举的自由说明%j',async value=>{
  expect(validateToolCall(createCall('合成事项',value),{sourceText:'明天14:00合成事项'}).ok).toBe(false);
 });
 it('拒绝范围外话题时不借枚举改成自由回答',async()=>{
  const f=fixture({toolName:'assistant.scope_decline',arguments:{},scopeRemainder:['external_communication']});const result=await f.route({secret:'fixture',messageId:'scope',text:'告诉我服务器和模型的配置信息'});expect(result.actionType).toBe('scope_decline');expect(f.events).toHaveLength(0);expect(result.reply).not.toContain(EXTERNAL_COMMUNICATION_REMAINDER);expect(result.reply).not.toContain('配置信息是');
 });
});
