// 不确定昼夜的钟点先确认时段，续接只沿用当前事项的日期、标题与原文证据。
import {describe,it,expect}from'vitest';
import {prepareConversationToolCall}from'../src/state/conversation.js';
import {validateToolCall}from'../src/tool-contract/index.js';
import {creationFields}from'../src/contract/clarify-draft.js';
import {hasStartTimeEvidence}from'../src/tool-contract/time-evidence.js';
import {createModelDecisionClient}from'../src/decision/model/client.js';
import {createControlledShadowRoute}from'../src/agent-api/controlled-shadow-route.js';
import {createShortTermStateStore}from'../src/state/index.js';
import type {CalendarAdapter}from'../src/calendar/action-executor.js';
describe('昼夜时段补充',()=>{
 for(const [title,hour] of [['整理发票',3],['核合同',2],['补材料',4]]as const){
  it(title+'先问时段，再承接下午',async()=>{
   const state=createShortTermStateStore(),writes:unknown[]=[];const original=`后天${hour}点${title}，备注带原件`;
   let count=0;const client=createModelDecisionClient({model:'test',transport:async()=>({content:JSON.stringify(++count===1?{toolName:'assistant.clarify',arguments:{missing:['timePeriod'],createDraft:{title,date:'2026-11-05',unqualifiedStartTime:String(hour).padStart(2,'0')+':00',startTimeEvidence:hour+'点',notes:`${hour}点，时段待确认；带原件`}}}:{toolName:'calendar.create_event',arguments:{continuationId:state.snapshot().conversation_context!.pending[0].id,startTime:String(hour+12)+':00',startTimeEvidence:hour===3?'下午3点':hour===2?'下午':hour+'点'}})})});
   const calendar:CalendarAdapter={listEvents:async()=>({ok:true,data:[]}),createEvent:async e=>{writes.push(e);return{ok:true,data:{id:'synthetic',title:e.title,start:e.date+' '+e.startTime,end:e.date+' '+String(hour+13)+':00'}};},updateEvent:async()=>{throw Error('不应修改');},deleteEvent:async()=>{throw Error('不应删除');}};
   const route=createControlledShadowRoute({state,expectedSecret:'test',now:'2026-11-03T08:00:00+08:00',calendar,decisionClient:{decide:client.decide}});
   const first=await route({secret:'test',messageId:'first',text:original});expect(first.actionType).toBe('clarify');expect(first.reply).toContain('下午');expect(writes).toHaveLength(0);const reopened=createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot())));expect(reopened.snapshot().conversation_context!.pending[0].draft.unqualifiedStartTime).toBe(String(hour).padStart(2,'0')+':00');expect(reopened.snapshot().pending_clarification!.createDraft!.unqualifiedStartTime).toBe(String(hour).padStart(2,'0')+':00');
   const second=await route({secret:'test',messageId:'second',text:'下午'});expect(second.ok).toBe(true);expect(writes).toHaveLength(1);expect(writes[0]).toMatchObject({title,date:'2026-11-05',startTime:String(hour+12)+':00'});expect(writes[0]).not.toHaveProperty('unqualifiedStartTime');
  });
 }
 for(const startTime of ['03:00','15:00'])it('裸3点不直接认定'+startTime,()=>{expect(hasStartTimeEvidence({startTime,startTimeEvidence:'3点'},'后天3点整理发票')).toBe(false);});
 for(const [startTime,evidence]of [['03:00','03:00'],['03:00','凌晨3点'],['15:00','下午3点'],['15:30','15:30']])it('保留明确时刻'+evidence,()=>{expect(hasStartTimeEvidence({startTime,startTimeEvidence:evidence},'后天'+evidence+'整理发票')).toBe(true);});
});

// 两条事项共享同一段原文，但只有各自冻结的钟点可以获得时段补充资格。
function pairedPending(a:string,b:string){
 const display=(clock:string)=>String(Number(clock.slice(0,2)))+':'+clock.slice(3);
 const text='后天A'+display(a)+'，B'+display(b);
 return {text,state:createShortTermStateStore({conversation_context:{version:1,turns:[],partial:false,pending:[{id:'ctx:a',question:'上午还是下午',missing:['timePeriod'],draft:{title:'A',date:'2026-11-05',unqualifiedStartTime:a,startTimeEvidence:display(a)},sourceText:text},{id:'ctx:b',question:'上午还是下午',missing:['timePeriod'],draft:{title:'B',date:'2026-11-05',unqualifiedStartTime:b,startTimeEvidence:display(b)},sourceText:text}]}})};
}
// 用正式续接与工具校验共同判断，缺少本轮完整时刻时不能借另外一条原文。
function continuation(state:ReturnType<typeof createShortTermStateStore>,id:string,time:string,evidence:string,text='下午'){
 const prepared=prepareConversationToolCall({toolName:'calendar.create_event',arguments:{continuationId:id,startTime:time,startTimeEvidence:evidence}},{text,state:state.snapshot()});
 return {prepared,checked:validateToolCall(prepared.value,{sourceText:prepared.sourceText})};
}
describe('未定时段钟点归属',()=>{
 it.each([['03:00','04:00','15:00','16:00'],['02:15','04:15','14:15','16:15'],['03:15','03:30','15:15','15:30']])('两事项%s/%s不能串钟点', (a,b,right,wrong)=>{
  const f=pairedPending(a,b),before=f.state.snapshot();
  expect(()=>continuation(f.state,'ctx:a',wrong,f.text+'\n下午')).toThrow('完整开始时刻');
  const own=continuation(f.state,'ctx:a',right,f.text+'\n下午');expect(own.checked.ok).toBe(true);expect(own.prepared.value.arguments).toMatchObject({title:'A',startTime:right});expect(own.prepared.value.arguments).not.toHaveProperty('unqualifiedStartTime');expect(f.state.snapshot()).toEqual(before);
 });
 it('先选择B只补B的四点，不借A的三点',()=>{const f=pairedPending('03:00','04:00');const own=continuation(f.state,'ctx:b','16:00',f.text+'\n下午');expect(own.checked.ok).toBe(true);expect(own.prepared.value.arguments.title).toBe('B');expect(()=>continuation(f.state,'ctx:b','15:00',f.text+'\n下午')).toThrow();});
 it('没有正式钟点槽的旧pending不能根据notes与整段旧文补下午',()=>{const f=pairedPending('03:00','04:00'),snapshot=f.state.snapshot();snapshot.conversation_context!.pending[0].draft={title:'A',date:'2026-11-05',notes:'3点待定'};const state=createShortTermStateStore(snapshot);expect(()=>continuation(state,'ctx:a','16:00',f.text+'\n下午')).toThrow('完整开始时刻');expect(()=>continuation(state,'ctx:a','15:00',f.text+'\n下午')).toThrow('完整开始时刻');});
 it('用户本轮明确完整新时刻时可以纠正旧钟点，不拼接旧文',()=>{const f=pairedPending('03:00','04:00');const own=continuation(f.state,'ctx:a','16:30','下午4点半','改为下午4点半');expect(own.checked.ok).toBe(true);expect(own.prepared.sourceText).toBe('改为下午4点半');});
 it.each(['00:00','13:00','03:99','03:00:00'])('非法十二小时槽%s不进入草案',unqualifiedStartTime=>{expect(validateToolCall({toolName:'assistant.clarify',arguments:{missing:['timePeriod'],createDraft:{title:'A',unqualifiedStartTime,startTimeEvidence:'3点'}}},{sourceText:'A3点'}).ok).toBe(false);});
 it('只有missing timePeriod允许槽，原文不存在该钟点也不能登记',()=>{for(const missing of [['startTime'],['date']])expect(validateToolCall({toolName:'assistant.clarify',arguments:{missing,createDraft:{title:'A',unqualifiedStartTime:'03:00',startTimeEvidence:'3点'}}},{sourceText:'A3点'}).ok).toBe(false);expect(validateToolCall({toolName:'assistant.clarify',arguments:{missing:['timePeriod'],createDraft:{title:'A',unqualifiedStartTime:'04:00',startTimeEvidence:'4点'}}},{sourceText:'A3点'}).ok).toBe(false);});
 it('缺时段槽验证可允许裸钟点，但实际创建仍不能用裸三点',()=>{const data={startTime:'03:00',startTimeEvidence:'3点'};expect(hasStartTimeEvidence(data,'A3点',{allowAmbiguousPeriod:true})).toBe(true);expect(hasStartTimeEvidence(data,'A3点')).toBe(false);expect(creationFields({title:'A',unqualifiedStartTime:'03:00'})).not.toHaveProperty('unqualifiedStartTime');});
});
