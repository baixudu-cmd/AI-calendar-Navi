// 硬时间窗口通过真实合同、持久化与确认流程，全部使用合成日历和待办。
import {expect,it} from 'vitest';
import {validateToolCall,toolCallToCalendarAction} from '../src/tool-contract/index.js';
import {normalizeDecision} from '../src/contract/index.js';
import {executeScheduleProposal} from '../src/agent-api/schedule-flow.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {confirmSchedule} from '../src/scheduler/index.js';
import {proposeRangePlan,confirmRangePlan} from '../src/agent-api/range-planning.js';
import {normalizeRangeAction} from '../src/contract/range-plan.js';
import {applyConfirmedPlanTimes} from '../src/agent-api/plan-time-adjustment.js';
import {TOOL_SCHEMAS} from '../src/tool-contract/schemas.js';

const date='2026-11-04',now='2026-11-03T08:00:00+08:00';
const variants=[{start:'11:00',end:'14:00',last:'13:30'},{start:'12:00',end:'15:00',last:'14:30'},{start:'13:00',end:'16:00',last:'15:30'}];
// 工具合同与转换与线上顺序一致，测试禁止调用真实写入。
function fixture(){
 let state=createShortTermStateStore();let events:any[]=[];
 const calendar:any={listEvents:async()=>({ok:true,data:events}),createEvent:async()=>{throw Error('禁止日历写入');}};
 const run=async(args:any)=>{const checked=validateToolCall({toolName:'calendar.propose_schedule',arguments:args});if(!checked.ok)throw Error(checked.message);const action=toolCallToCalendarAction(checked.call);if(action.type!=='propose_schedule')throw Error('动作类型错误');return executeScheduleProposal({action,calendar,state,now,defaultDate:date});};
 return {get state(){return state;},calendar,run,setBusy(start:string,end:string){events=[{id:'busy',title:'已有会议',start:date+' '+start,end:date+' '+end}];},reopen(){state=createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot())));}};
}
// 构造独立事项，避免把自然语言例句写入匹配规则。
function task(v:typeof variants[number]){return {id:'task:window',title:'校对合同',durationMinutes:30,preferredStartTime:v.start,preferredEndTime:v.end};}

it.each(variants)('单日候选整项必须在上限前结束，允许刚好填满：%j',async v=>{
 const f=fixture();f.setBusy(v.start,v.last);const result=await f.run({date,preferredStartTime:v.start,preferredEndTime:v.end,items:[{title:'核对票据',durationMinutes:30}]});
 expect(result.ok).toBe(true);const pending=f.state.snapshot().pending_schedule!;expect(pending.options).toHaveLength(1);expect(pending.options[0].items[0]).toMatchObject({startTime:v.last,endTime:v.end,preferredStartTime:v.start,preferredEndTime:v.end});
 f.reopen();expect(f.state.snapshot().pending_schedule).toEqual(pending);
 const checked=normalizeDecision({type:'propose_schedule',date,preferredStartTime:v.start,preferredEndTime:v.end,items:[{title:'核对票据',durationMinutes:30}]});expect(checked).toMatchObject({ok:true,action:{preferredEndTime:v.end}});
});
it.each(variants)('没有足够窗口时不悄悄滑到上限外：%j',async v=>{
 const f=fixture();f.setBusy(v.start,v.end);const result=await f.run({date,preferredStartTime:v.start,preferredEndTime:v.end,items:[{title:'核对票据',durationMinutes:30}]});
 expect(result.ok).toBe(false);expect(f.state.snapshot().pending_schedule).toBeUndefined();expect(f.state.snapshot().pending_plan?.items).toHaveLength(0);expect(f.state.snapshot().pending_plan?.tasks[0].preferredEndTime).toBe(v.end);
});
it.each(variants)('跨轮改时继承上限，确认不能绕过，明确解除才允许：%j',async v=>{
 const f=fixture();await f.run({date,preferredStartTime:v.start,preferredEndTime:v.end,items:[{title:'核对票据',durationMinutes:30}]});f.reopen();
 await f.run({contextRef:'pending_schedule',preferredStartTime:v.last,items:[]});let pending=f.state.snapshot().pending_schedule!;expect(pending.options[0].items[0].preferredEndTime).toBe(v.end);
 expect(confirmSchedule({pendingSchedule:pending,confirmed:true,itemChanges:[{startTime:v.end}]}).ok).toBe(false);
 const allowed=validateToolCall({toolName:'calendar.confirm_schedule',arguments:{confirmed:true,itemChanges:[{startTime:v.end,preferredEndTime:null}]}});expect(allowed.ok).toBe(true);if(!allowed.ok)return;const action=toolCallToCalendarAction(allowed.call);if(action.type!=='confirm_schedule')throw Error('确认类型错误');expect(confirmSchedule({pendingSchedule:pending,...action}).ok).toBe(true);
 await f.run({contextRef:'pending_schedule',preferredEndTime:null,items:[{title:'核对票据',durationMinutes:30}]});pending=f.state.snapshot().pending_schedule!;expect(pending.options[0].items[0].preferredEndTime).toBeUndefined();
});
it.each(variants)('多日方案保留硬窗口、重启和确认改时校验：%j',async v=>{
 const f=fixture();const result=await proposeRangePlan({action:{type:'plan_range',startDate:date,endDate:'2026-11-05',tasks:[task(v)],settings:{bufferMinutes:0}},calendar:f.calendar,state:f.state,now});expect(result.ok).toBe(true);
 f.reopen();const plan=f.state.snapshot().pending_plan!;expect(plan.tasks[0].preferredEndTime).toBe(v.end);expect(plan.items[0].startTime>=v.start).toBe(true);expect(plan.items[0].endTime<=v.end).toBe(true);
 const denied=applyConfirmedPlanTimes(plan,[{id:task(v).id,startTime:v.end,startTimeEvidence:v.end}]);expect(denied.ok).toBe(false);
 const exact=applyConfirmedPlanTimes(plan,[{id:task(v).id,startTime:v.last,startTimeEvidence:v.last}]);expect(exact.ok).toBe(true);
 const early=applyConfirmedPlanTimes(plan,[{id:task(v).id,startTime:'09:00',startTimeEvidence:'09:00'}]);expect(early.ok).toBe(false);
 const patched=structuredClone(plan);patched.items[0].startTime=v.end;patched.items[0].endTime='17:00';f.state.update({pending_plan:patched});let writes=0;const confirmed=await confirmRangePlan({action:{type:'confirm_plan',planId:plan.id,confirmed:true},state:f.state,calendar:f.calendar,now,save:async()=>{},execute:async()=>{writes++;throw Error('禁止写入');}});expect(confirmed.ok).toBe(false);expect(writes).toBe(0);
});
it.each(variants)('多日续改省略上限沿用、null明确解除：%j',async v=>{
 const f=fixture();await proposeRangePlan({action:{type:'plan_range',startDate:date,endDate:date,tasks:[task(v)]},calendar:f.calendar,state:f.state,now});
 const run=async(change:any)=>{const checked=normalizeRangeAction('plan_range',{type:'plan_range',startDate:date,endDate:date,contextRef:'pending_plan',taskChanges:[{id:task(v).id,...change}]});if(!checked.ok||checked.action.type!=='plan_range')throw Error('合同拒绝');return proposeRangePlan({action:checked.action,calendar:f.calendar,state:f.state,now});};
 await run({notes:'带原件'});expect(f.state.snapshot().pending_plan?.tasks[0].preferredEndTime).toBe(v.end);
 await run({preferredEndTime:null});expect(f.state.snapshot().pending_plan?.tasks[0].preferredEndTime).toBeUndefined();
});
it.each(['14:00','11:00','10:00',null,13])('不接受反向、相等或非法上限：%j',end=>{
 const checked=validateToolCall({toolName:'calendar.propose_schedule',arguments:{date,preferredStartTime:'14:00',preferredEndTime:end,items:[{title:'校对',durationMinutes:30}]}});expect(checked.ok).toBe(end===null);
});
it('单日和多日工具目录都公开上限字段',()=>{
 for(const name of ['calendar.propose_schedule','calendar.create_and_propose_schedule','calendar.confirm_schedule','calendar.plan_range'] as const)expect(JSON.stringify(TOOL_SCHEMAS[name])).toContain('preferredEndTime');
});

it('逐项时间窗口互不覆盖，组合确认不能把后一项挪出窗口',async()=>{
 const f=fixture();const result=await f.run({date,items:[{title:'校对甲',durationMinutes:30,preferredStartTime:'11:00',preferredEndTime:'12:00'},{title:'校对乙',durationMinutes:30,preferredStartTime:'14:00',preferredEndTime:'15:00'}]});expect(result.ok).toBe(true);
 const pending=f.state.snapshot().pending_schedule!;expect(pending.options[0].items.map(item=>[item.startTime,item.preferredEndTime])).toEqual([['11:00','12:00'],['14:00','15:00']]);
 expect(confirmSchedule({pendingSchedule:pending,confirmed:true,itemChanges:[{itemNumber:2,startTime:'15:00'}]}).ok).toBe(false);
});
it('多日拆分任务逐段遵守每天上限，不能借下一天扩展当天窗口',async()=>{
 const f=fixture();const result=await proposeRangePlan({action:{type:'plan_range',startDate:date,endDate:'2026-11-05',tasks:[{id:'split:1',title:'长材料',durationMinutes:120,preferredStartTime:'11:00',preferredEndTime:'12:00',splitAllowed:true,minBlockMinutes:30}],settings:{bufferMinutes:0}},calendar:f.calendar,state:f.state,now});expect(result.ok).toBe(true);
 const plan=f.state.snapshot().pending_plan!;expect(plan.items).toHaveLength(2);expect(plan.items.map(item=>[item.startTime,item.endTime])).toEqual([['11:00','12:00'],['11:00','12:00']]);
});
