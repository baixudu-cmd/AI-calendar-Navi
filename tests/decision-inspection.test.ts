// 本轮检查使用合成adapter和注入模型，验证读取预算、原文续接及失败时停止决策。
import {describe,it,expect,vi} from 'vitest';
import {withDecisionInspection,DECISION_INSPECTION_LIMITS} from '../src/agent-api/decision-inspection.js';
import {normalizeDecision} from '../src/contract/index.js';
import {validateToolCall} from '../src/tool-contract/validator.js';
import {toolCallToCalendarAction} from '../src/tool-contract/adapter.js';
import {buildModelDecisionMessages} from '../src/decision/model/prompt.js';
import type {DecisionRequest} from '../src/decision/index.js';

const now='2026-11-03T08:00:00+08:00';
const request:DecisionRequest={text:'请按刚才交代处理',state:{},now,timezone:'Asia/Shanghai'};
const saved={id:'event-1',title:'项目会',start:'2026-11-04 14:00',end:'2026-11-04 15:30',notes:'带项目介绍'};

// adapter只开放受控读取，写入spy用于证明检查层没有代为执行。
function fixture(result:unknown={ok:true,data:[saved]}){
 const calendar:any={listEvents:vi.fn(async()=>result),createEvent:vi.fn(),updateEvent:vi.fn(),deleteEvent:vi.fn()};
 return {calendar,setReadPurpose:vi.fn()};
}
// 两次决策保留原问题，第二次只增加可信读取投影。
describe('一次只读检查后继续决策',()=>{
 it.each([
  ['明天材料会三点结束，开始不动。',{endTime:'15:00'}],
  ['给明天项目会备注再加采购周期，原来的也留着。',{notes:'带项目介绍；采购周期'}],
  ['明天那场往后半小时，原来多长就多长。',{startTime:'14:30',endTime:'16:00'}],
 ])('读取现有字段再处理：%s',async(text,patch)=>{
  const f=fixture();let inspection:any;
  const decide=vi.fn(async(r:DecisionRequest)=>{if(!r.calendarInspection)return {type:'list_events',date:'2026-11-04',forDecision:true};inspection=r.calendarInspection;return {type:'update_event',target:{kind:'event_query',date:'2026-11-04',title:'项目会'},patch};});
  const result=await withDecisionInspection({decide},f).decide({...request,text});
  expect(result).toMatchObject({type:'update_event',patch});expect(decide).toHaveBeenCalledTimes(2);expect(f.calendar.listEvents).toHaveBeenCalledOnce();expect(f.calendar.listEvents).toHaveBeenCalledWith({date:'2026-11-04'});
  expect(decide.mock.calls[1][0]).toMatchObject({text,state:{},now,calendarInspection:{events:[saved],complete:true,readAt:now,scope:'current_turn',authorityForWrites:false}});
  expect(f.setReadPurpose).toHaveBeenCalledWith('support');expect(inspection.events[0]).not.toBe(saved);
  for(const write of [f.calendar.createEvent,f.calendar.updateEvent,f.calendar.deleteEvent])expect(write).not.toHaveBeenCalled();
 });
 it('未标记的列表查询和原动作身份保持不变',async()=>{const f=fixture(),action={type:'list_events',date:'2026-11-04'},decide=vi.fn(async()=>action);expect(await withDecisionInspection({decide},f).decide(request)).toBe(action);expect(decide).toHaveBeenCalledOnce();expect(f.calendar.listEvents).not.toHaveBeenCalled();});
 it('第二次再次要求检查时拒绝，不循环读取',async()=>{const f=fixture(),decide=vi.fn(async()=>({type:'list_events',date:'2026-11-04',forDecision:true}));expect(await withDecisionInspection({decide},f).decide(request)).toMatchObject({action:'__tool_schema_rejected__',decisionInspectionFailure:{code:'repeated_inspection'}});expect(decide).toHaveBeenCalledTimes(2);expect(f.calendar.listEvents).toHaveBeenCalledOnce();});
 it.each([
  {range:{startDate:'2026-11-04',endDate:'2026-12-05'}},
  {range:{startDate:'2026-11-05',endDate:'2026-11-04'}},
  {date:'2026-02-30'},
  {date:'2026-11-04',range:{startDate:'2026-11-04',endDate:'2026-11-04'}},
 ])('拒绝无法核对或超过31天的检查范围：%j',async query=>{const f=fixture(),decide=vi.fn(async()=>({type:'list_events',...query,forDecision:true}));expect(await withDecisionInspection({decide},f).decide(request)).toMatchObject({decisionInspectionFailure:{code:'invalid_query'}});expect(f.calendar.listEvents).not.toHaveBeenCalled();expect(decide).toHaveBeenCalledOnce();});
 it('31天范围只读一次且不自动扩大',async()=>{const f=fixture(),query={range:{startDate:'2026-11-01',endDate:'2026-12-01'}};let n=0;const decide=async()=>++n===1?{type:'list_events',...query,forDecision:true}:{type:'conversation_reply',kind:'discuss'};await withDecisionInspection({decide},f).decide(request);expect(f.calendar.listEvents).toHaveBeenCalledOnce();expect(f.calendar.listEvents).toHaveBeenCalledWith(query);});
 it.each([
  [{ok:false,code:'network_error',message:'读取失败'},'read_failed'],
  [{ok:true,data:[saved],partial:true},'incomplete_read'],
  [{ok:true,data:[saved],complete:false},'incomplete_read'],
  [{ok:true,data:null},'incomplete_read'],
  [{ok:true,data:[{...saved,id:''}]},'invalid_events'],
  [{ok:true,data:[saved,{...saved}]},'invalid_events'],
 ])('失败或不完整读取不会继续交给模型：%j',async(result,code)=>{const f=fixture(result),decide=vi.fn(async()=>({type:'list_events',date:'2026-11-04',forDecision:true}));expect(await withDecisionInspection({decide},f).decide(request)).toMatchObject({decisionInspectionFailure:{code,complete:false}});expect(decide).toHaveBeenCalledOnce();});
 it('读取抛异常后不重试、不进入第二次决策',async()=>{const f=fixture();f.calendar.listEvents.mockRejectedValue(Error('断开'));const decide=vi.fn(async()=>({type:'list_events',date:'2026-11-04',forDecision:true}));expect(await withDecisionInspection({decide},f).decide(request)).toMatchObject({decisionInspectionFailure:{code:'read_failed'}});expect(decide).toHaveBeenCalledOnce();expect(f.calendar.listEvents).toHaveBeenCalledOnce();});
 it.each([
  {label:'51个事项',data:Array.from({length:51},(_,i)=>({...saved,id:String(i)}))},
  {label:'备注超过字节预算',data:[{...saved,notes:'附'.repeat(DECISION_INSPECTION_LIMITS.maxBytes)}]},
 ])('超过预算时保留partial失败：$label',async({data})=>{const f=fixture({ok:true,data}),decide=vi.fn(async()=>({type:'list_events',date:'2026-11-04',forDecision:true}));expect(await withDecisionInspection({decide},f).decide(request)).toMatchObject({decisionInspectionFailure:{code:'budget_exceeded',complete:false,partial:true}});expect(decide).toHaveBeenCalledOnce();});
 it('完整空查询可以进入第二次决策，但不代表写入授权',async()=>{const f=fixture({ok:true,data:[]});let seen:any;await withDecisionInspection({async decide(r){if(!r.calendarInspection)return {type:'list_events',date:'2026-11-04',forDecision:true};seen=r.calendarInspection;return {type:'clarify',missing:['target'],question:'请补充事项。'};}},f).decide(request);expect(seen).toMatchObject({events:[],complete:true,authorityForWrites:false});});
 it('拒绝组合里隐藏检查后接写入',async()=>{const f=fixture(),decide=vi.fn(async()=>({type:'compose_turn',actions:[{type:'list_events',date:'2026-11-04',forDecision:true},{type:'create_event',event:{}}]}));expect(await withDecisionInspection({decide},f).decide(request)).toMatchObject({decisionInspectionFailure:{code:'invalid_query'}});expect(f.calendar.listEvents).not.toHaveBeenCalled();});
 it('检查投影不包含提供商额外元数据或外部传入检查',async()=>{const f=fixture({ok:true,data:[{...saved,providerMetadata:'不可转发'}]});let seen:any;await withDecisionInspection({async decide(r){if(!r.calendarInspection)return {type:'list_events',date:'2026-11-04',forDecision:true};seen=r.calendarInspection;return {type:'conversation_reply',kind:'discuss'};}},f).decide({...request,calendarInspection:{} as any});expect(seen.events[0]).toEqual(saved);});
 it.each([{ok:true,data:[saved]},{ok:false,code:'network_error',message:'断开'}])('读取结束恢复先前用途：%j',async result=>{const f=fixture(result),restore=vi.fn();let n=0;await withDecisionInspection({async decide(){return ++n===1?{type:'list_events',date:'2026-11-04',forDecision:true}:{type:'conversation_reply',kind:'discuss'};}},{calendar:f.calendar,setReadPurpose:()=>restore}).decide(request);expect(restore).toHaveBeenCalledOnce();});
});

// 工具、适配和内部合同必须保留标记，消息构造只投影本轮注入事实。
describe('检查动作合同与消息投影',()=>{
 it('工具校验到内部合同贯通forDecision',()=>{const tool=validateToolCall({toolName:'calendar.list_events',arguments:{date:'2026-11-04',forDecision:true}});expect(tool.ok).toBe(true);if(!tool.ok)throw Error('工具合同失败');const action=toolCallToCalendarAction(tool.call);expect(action).toMatchObject({type:'list_events',date:'2026-11-04',forDecision:true});expect(normalizeDecision(action)).toMatchObject({ok:true,action:{forDecision:true}});});
 it('只读检查开关不接受任意字符串',()=>{expect(validateToolCall({toolName:'calendar.list_events',arguments:{date:'2026-11-04',forDecision:'yes'}}).ok).toBe(false);expect(normalizeDecision({type:'list_events',date:'2026-11-04',forDecision:'yes'}).ok).toBe(false);});
 it('模型消息保留可信本轮读取、原文和权限说明',()=>{const calendarInspection:any={query:{date:'2026-11-04'},events:[saved],complete:true,readAt:now,scope:'current_turn',authorityForWrites:false};const messages=buildModelDecisionMessages({...request,calendarInspection});const value=JSON.parse(messages[1].content);expect(value.calendarInspection).toEqual(calendarInspection);expect(value.text).toBe(request.text);});
});
