// 规划续接测试用合成日历检查精确改时、证据绑定和重启，不调用模型或外部服务。
import {it,expect} from 'vitest';
import {proposeRangePlan,confirmRangePlan} from '../src/agent-api/range-planning.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {prepareConversationToolCall} from '../src/state/conversation.js';
import {validateToolCall,toolCallToCalendarAction} from '../src/tool-contract/index.js';
import {planRange} from '../src/scheduler/range-planner.js';
const now='2026-05-03T09:00:00+08:00';
// 生成完全隔离的方案和可观察写入记录。
async function fixture(tasks:any[]=[{id:'contract',title:'核合同',durationMinutes:60,durationEstimated:true,notes:'R13',location:'会议室',reminderMinutes:[10,30]}]){
 const state=createShortTermStateStore(),busy:any[]=[],created:any[]=[];
 const calendar:any={listEvents:async()=>({ok:true,data:busy}),createEvent:async()=>{throw Error('不允许直接创建');}};
 await proposeRangePlan({action:{type:'plan_range',startDate:'2026-05-04',endDate:'2026-05-04',tasks},state,calendar,now});
 const execute=async(event:any)=>{created.push(event);return {ok:true,calendarChanged:true,actionType:'create_event',requestId:'test',reply:'记下了'};};
 return {state,busy,created,calendar,execute};
}
// 使用正式续接和校验入口，不绕过模型参数合同。
function action(f:Awaited<ReturnType<typeof fixture>>,toolName:string,args:any,text:string){
 const p=prepareConversationToolCall({toolName,arguments:args},{text,state:f.state.snapshot(),now});
 const valid=validateToolCall(p.value,{sourceText:p.sourceText});
 expect(valid.ok).toBe(true);if(!valid.ok)throw Error(valid.message);
 return toolCallToCalendarAction(valid.call) as any;
}
it.each([['10:00','上午10点','11:00'],['10:10','10:10','11:10'],['15:30','下午3点半','16:30']])('采用明确时刻%s后保留原用时和附属信息',async(start,evidence,end)=>{
 const f=await fixture(),id=f.state.snapshot().pending_plan!.id;
 const a=action(f,'calendar.confirm_plan',{planId:id,confirmed:true,taskChanges:[{id:'contract',startTime:start,startTimeEvidence:evidence}]},'那就'+evidence+'吧');
 const r=await confirmRangePlan({action:a,...f,save:async()=>{},now});
 expect(r.ok).toBe(true);expect(f.created).toEqual([expect.objectContaining({date:'2026-05-04',startTime:start,endTime:end,notes:'R13',location:'会议室',reminderMinutes:[10,30]})]);
 expect(f.state.snapshot().pending_plan).toBeUndefined();
});
it('续改省略日期范围时只继承当前方案，精确时刻重启后保留',async()=>{
 const f=await fixture();const a=action(f,'calendar.plan_range',{contextRef:'pending_plan',taskChanges:[{id:'contract',startTime:'10:10',startTimeEvidence:'10:10'}]},'先改成10:10，别创建');
 const r=await proposeRangePlan({action:a,...f,now});expect(r.ok).toBe(true);expect(f.created).toHaveLength(0);
 const restarted=createShortTermStateStore(JSON.parse(JSON.stringify(f.state.snapshot()))),p=restarted.snapshot().pending_plan!;
 expect(p.tasks[0].startTime).toBe('10:10');expect(p.items[0]).toMatchObject({date:'2026-05-04',startTime:'10:10',endTime:'11:10'});
});
it('调整一项不移动另一项，也不改变另一项用时',async()=>{
 const f=await fixture([{id:'a',title:'合同',durationMinutes:30},{id:'b',title:'复盘',durationMinutes:90}]);
 const old=f.state.snapshot().pending_plan!,other=old.items.find(i=>i.taskId==='b')!;
 const a=action(f,'calendar.confirm_plan',{planId:old.id,confirmed:true,taskChanges:[{id:'a',startTime:'14:00',startTimeEvidence:'14:00'}]},'合同那项就14:00');
 expect((await confirmRangePlan({action:a,...f,save:async()=>{},now})).ok).toBe(true);
 expect(f.created[0]).toMatchObject({startTime:'14:00',endTime:'14:30'});expect(f.created[1]).toMatchObject({date:other.date,startTime:other.startTime,endTime:other.endTime});
});
it.each(['确认','上午9点','下午10点'])('本轮%s不能为10点改时提供假证据',async text=>{
 const f=await fixture(),before=f.state.snapshot().pending_plan;
 const v=validateToolCall({toolName:'calendar.confirm_plan',arguments:{planId:before!.id,confirmed:true,taskChanges:[{id:'contract',startTime:'10:00',startTimeEvidence:'上午10点'}]}},{sourceText:text});
 expect(v.ok).toBe(false);expect(f.created).toHaveLength(0);expect(f.state.snapshot().pending_plan).toEqual(before);
});
it.each(['calendar.plan_range','calendar.confirm_plan'])('固定时刻通过%s也不能遗漏本轮证据',async toolName=>{
 const f=await fixture(),p=f.state.snapshot().pending_plan!;
 const args=toolName==='calendar.plan_range'?{startDate:p.startDate,endDate:p.endDate,tasks:[{id:'a',title:'合同',durationMinutes:30,startTime:'10:00'}]}:{planId:p.id,confirmed:true,taskChanges:[{id:'contract',startTime:'10:00'}]};
 expect(validateToolCall({toolName,arguments:args},{sourceText:'确认'}).ok).toBe(false);
});
it('精确时刻冲突时不能悄悄后移，确认失败保留原方案',async()=>{
 const f=await fixture(),p=f.state.snapshot().pending_plan!;
 f.busy.push({id:'busy',title:'临时会议',start:'2026-05-04 10:00',end:'2026-05-04 11:00'});
 const a=action(f,'calendar.confirm_plan',{planId:p.id,confirmed:true,taskChanges:[{id:'contract',startTime:'10:00',startTimeEvidence:'10:00'}]},'就10:00');
 expect((await confirmRangePlan({action:a,...f,save:async()=>{},now})).ok).toBe(false);expect(f.created).toHaveLength(0);expect(f.state.snapshot().pending_plan).toEqual(p);
 const result=planRange({startDate:p.startDate,endDate:p.endDate,tasks:[{id:'a',title:'核合同',durationMinutes:60,startTime:'10:00'}],events:f.busy});
 expect(result.items).toHaveLength(0);expect(result.unscheduled).toHaveLength(1);
});
it.each(['unknown','expired','executing'])('无效方案%s不能借改时重新写入',async variant=>{
 const f=await fixture(),p=f.state.snapshot().pending_plan!;
 if(variant==='expired')f.state.update({pending_plan:{...p,expiresAt:Date.parse(now)-1}});
 if(variant==='executing')f.state.update({pending_plan:{...p,status:'executing'}});
 const r=await confirmRangePlan({action:{type:'confirm_plan',planId:variant==='unknown'?'plan:unknown':p.id,confirmed:true,taskChanges:[{id:'contract',startTime:'10:00',startTimeEvidence:'10:00'}]},...f,save:async()=>{},now});
 expect(r.ok).toBe(false);expect(f.created).toHaveLength(0);
});
it('未知任务或跨日变更要求重新预览，原草案不丢失',async()=>{
 const f=await fixture(),p=f.state.snapshot().pending_plan!;
 for(const change of [{id:'invented',startTime:'10:00',startTimeEvidence:'10:00'},{id:'contract',startTime:'10:00',startTimeEvidence:'10:00',preferredDate:'2026-05-05'}]){
  expect((await confirmRangePlan({action:{type:'confirm_plan',planId:p.id,confirmed:true,taskChanges:[change]},...f,save:async()=>{},now})).ok).toBe(false);
  expect(f.state.snapshot().pending_plan).toEqual(p);expect(f.created).toHaveLength(0);
 }
});
