// 单日禁排通过工具合同进入服务流程，只用内存日历核对持久化、续改和确认。
import {expect,it} from 'vitest';
import {validateToolCall,toolCallToCalendarAction} from '../src/tool-contract/index.js';
import {normalizeDecision} from '../src/contract/index.js';
import {executeScheduleProposal} from '../src/agent-api/schedule-flow.js';
import {confirmSchedule,proposeSchedule,formatScheduleProposalReply} from '../src/scheduler/index.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {overlapsExcludedWindows} from '../src/scheduler/excluded-windows.js';
import {TOOL_SCHEMAS} from '../src/tool-contract/schemas.js';

const date='2026-11-04',now='2026-11-03T08:00:00+08:00';
const variants=[{startTime:'12:00',endTime:'13:00'},{startTime:'12:00',endTime:'13:30'},{startTime:'12:00',endTime:'14:00'}];

// 验证器和适配器按生产顺序调用，日历写操作一旦触发就让用例失败。
function fixture(){
 let state=createShortTermStateStore();
 const calendar:any={listEvents:async()=>({ok:true,data:[]}),createEvent:async()=>{throw Error('禁止真实写入');}};
 const run=async(args:any)=>{
  const checked=validateToolCall({toolName:'calendar.propose_schedule',arguments:args});
  if(!checked.ok)throw Error(checked.message);
  const action=toolCallToCalendarAction(checked.call);
  if(action.type!=='propose_schedule')throw Error('工具类型错误');
  return executeScheduleProposal({action,calendar,state,now,defaultDate:date});
 };
 return {get state(){return state;},calendar,run,reopen(){state=createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot())));}};
}

// 明确用时和独立备注用于验证禁排来自结构化字段。
function item(window=variants[0]){return {title:'核合同',durationMinutes:30,notes:'普通备注',excludedWindows:[window],excludedWindowsEstimated:true};}

it.each(variants)('工具到单日方案全程保留并避开禁排窗口：%j',async window=>{
 const f=fixture(),result=await f.run({date,preferredStartTime:'12:00',items:[item(window)]});
 expect(result.ok).toBe(true);const pending=f.state.snapshot().pending_schedule!;
 expect(pending.options.length).toBeGreaterThan(0);
 for(const option of pending.options){const scheduled=option.items[0];expect(scheduled.excludedWindows).toEqual([window]);expect(scheduled.excludedWindowsEstimated).toBe(true);expect(overlapsExcludedWindows(scheduled.startTime,scheduled.endTime!,[window])).toBe(false);}
 expect(pending.options[0].items[0].startTime).toBe(window.endTime);
 expect(result.reply).toContain('本方案暂拟避开'+window.startTime+'–'+window.endTime);
 const internal=normalizeDecision({type:'propose_schedule',date,items:[item(window)]});expect(internal).toMatchObject({ok:true,action:{items:[{excludedWindows:[window],excludedWindowsEstimated:true}]}});
});

it.each(variants)('JSON重启与重新查看保留禁排及暂拟来源：%j',async window=>{
 const f=fixture();await f.run({date,preferredStartTime:'12:00',items:[item(window)]});const before=f.state.snapshot().pending_schedule;
 f.reopen();expect(f.state.snapshot().pending_schedule).toEqual(before);
 const reply=await f.run({contextRef:'pending_schedule',items:[]});expect(reply.ok).toBe(true);expect(f.state.snapshot().pending_schedule).toEqual(before);expect(reply.reply).toContain('本方案暂拟避开');
});

it.each(variants)('续改时省略禁排字段保留限制，显式空数组解除：%j',async window=>{
 const f=fixture();await f.run({date,preferredStartTime:'12:00',items:[item(window)]});
 await f.run({contextRef:'pending_schedule',preferredStartTime:'12:00',items:[{title:'核合同',durationMinutes:45}]});
 let pending=f.state.snapshot().pending_schedule!;expect(pending.options[0].items[0].excludedWindows).toEqual([window]);expect(pending.options[0].items[0].excludedWindowsEstimated).toBe(true);expect(pending.options[0].items[0].startTime).toBe(window.endTime);
 await f.run({contextRef:'pending_schedule',preferredStartTime:'12:00',items:[{title:'核合同',durationMinutes:45,excludedWindows:[]}]});
 pending=f.state.snapshot().pending_schedule!;expect(pending.options[0].items[0].excludedWindows).toEqual([]);expect(pending.options[0].items[0].excludedWindowsEstimated).toBeUndefined();expect(pending.options[0].items[0].startTime).toBe('12:00');
});

it.each(variants)('确认改时省略限制不能绕过禁排，显式解除后才允许：%j',async window=>{
 const f=fixture();await f.run({date,preferredStartTime:'12:00',items:[item(window)]});f.reopen();const pendingSchedule=f.state.snapshot().pending_schedule!;
 const denied=confirmSchedule({pendingSchedule,confirmed:true,itemChanges:[{startTime:'12:00'}]});expect(denied.ok).toBe(false);
 const cleared=validateToolCall({toolName:'calendar.confirm_schedule',arguments:{confirmed:true,itemChanges:[{startTime:'12:00',excludedWindows:[]}]}});
 expect(cleared.ok).toBe(true);if(!cleared.ok)return;const action=toolCallToCalendarAction(cleared.call);if(action.type!=='confirm_schedule')throw Error('确认类型错误');
 const accepted=confirmSchedule({pendingSchedule,...action});expect(accepted.ok).toBe(true);
 if(!accepted.ok||!('action'in accepted)||accepted.action.type!=='create_event')throw Error('确认未生成草案');
 expect(accepted.action.event.startTime).toBe('12:00');expect(accepted.action.event).not.toHaveProperty('excludedWindows');expect(accepted.action.event).not.toHaveProperty('excludedWindowsEstimated');
});

it.each(variants)('旧候选本身落入禁排窗口时直接确认也会拒绝：%j',async window=>{
 const f=fixture();await f.run({date,items:[item(window)]});const pending=structuredClone(f.state.snapshot().pending_schedule!);
 pending.options[0].items[0].startTime='12:00';pending.options[0].items[0].endTime='12:30';
 expect(confirmSchedule({pendingSchedule:pending,confirmed:true}).ok).toBe(false);
});

it.each(variants)('半开边界允许任务在禁排前结束或禁排后开始：%j',async window=>{
 const f=fixture();for(const preferredStartTime of ['11:30',window.endTime]){
  const result=await proposeSchedule({calendar:f.calendar,date,items:[{...item(window),preferredStartTime}],preferences:{preferredStartTimes:[preferredStartTime]},optionCount:1});
  expect(result.ok).toBe(true);if(!result.ok)return;expect(result.pendingSchedule.options[0].items[0].startTime).toBe(preferredStartTime);
  expect(confirmSchedule({pendingSchedule:result.pendingSchedule,confirmed:true}).ok).toBe(true);
 }
});

it.each([
 [{startTime:'12:00',endTime:'12:00'}],
 [{startTime:'13:00',endTime:'12:00'}],
 [{startTime:'24:00',endTime:'25:00'}],
 [{startTime:'9:00',endTime:'10:00'}],
 Array.from({length:9},()=>variants[0]),null,
].map(excludedWindows=>({excludedWindows})))('非法窗口在合同、排期和确认入口都拒绝：%j',async({excludedWindows})=>{
 const bad={...item(),excludedWindows};
 expect(validateToolCall({toolName:'calendar.propose_schedule',arguments:{date,items:[bad]}}).ok).toBe(false);
 expect(normalizeDecision({type:'propose_schedule',date,items:[bad]})).toMatchObject({ok:true,action:{type:'clarify'}});
 expect(validateToolCall({toolName:'calendar.confirm_schedule',arguments:{confirmed:true,itemChanges:[{excludedWindows}]}}).ok).toBe(false);
 const f=fixture();expect((await proposeSchedule({calendar:f.calendar,date,items:[bad as any]})).ok).toBe(false);
 await f.run({date,items:[item()]});const pending=f.state.snapshot().pending_schedule!;
 expect(confirmSchedule({pendingSchedule:pending,confirmed:true,itemChanges:[{excludedWindows:excludedWindows as any}]}).ok).toBe(false);
 pending.options[0].items[0].excludedWindows=excludedWindows as any;const restored=createShortTermStateStore(JSON.parse(JSON.stringify({pending_schedule:{date,options:[pending.options[0]]}})));expect(restored.snapshot().pending_schedule).toBeUndefined();
});

it.each([null,1,'true'])('非法暂拟标记不能静默消失：%j',estimated=>{
 expect(validateToolCall({toolName:'calendar.propose_schedule',arguments:{date,items:[{...item(),excludedWindowsEstimated:estimated}]}}).ok).toBe(false);
 expect(validateToolCall({toolName:'calendar.confirm_schedule',arguments:{confirmed:true,itemChanges:[{excludedWindowsEstimated:estimated}]}}).ok).toBe(false);
});

it('禁排只影响本项任务，其他任务可使用该时段',async()=>{
 const f=fixture(),proposal=await proposeSchedule({calendar:f.calendar,date,optionCount:1,items:[{title:'其他任务',durationMinutes:30,preferredStartTime:'12:00'},item()]});
 expect(proposal.ok).toBe(true);if(!proposal.ok)return;const items=proposal.pendingSchedule.options[0].items;expect(items[0].startTime).toBe('12:00');expect(items[1].startTime).toBe('13:00');
});

it('单日转多日预览继续保留禁排，不从备注提取约束',async()=>{
 const f=fixture();const result=await f.run({date,items:[{...item(),durationMinutes:300,excludedWindows:[{startTime:'09:00',endTime:'18:00'}]}]});
 expect(result.actionType).toBe('plan_range');expect(f.state.snapshot().pending_plan!.tasks[0].excludedWindows).toEqual([{startTime:'09:00',endTime:'18:00'}]);expect(f.state.snapshot().pending_plan!.items).toEqual([]);
 const ordinary=await f.run({date,preferredStartTime:'12:00',items:[{title:'普通任务',durationMinutes:30,notes:'避开饭点'}]});expect(ordinary.ok).toBe(true);expect(f.state.snapshot().pending_schedule!.options[0].items[0].startTime).toBe('12:00');
});

it('缺省字段兼容旧方案，明确窗口不显示暂拟且schema暴露所有入口',async()=>{
 const f=fixture();await f.run({date,items:[{title:'旧事项',durationMinutes:30}]});f.reopen();expect(confirmSchedule({pendingSchedule:f.state.snapshot().pending_schedule,confirmed:true}).ok).toBe(true);
 await f.run({date,items:[{...item(),excludedWindowsEstimated:false}]});expect(formatScheduleProposalReply(f.state.snapshot().pending_schedule!)).not.toContain('本方案暂拟');
 for(const name of ['calendar.propose_schedule','calendar.create_and_propose_schedule']as const){const schema:any=TOOL_SCHEMAS[name].parameters.properties.items;expect(schema.items.properties.excludedWindows.maxItems).toBe(8);}
 const schema:any=TOOL_SCHEMAS['calendar.confirm_schedule'].parameters.properties.itemChanges;expect(schema.items.properties.excludedWindows.maxItems).toBe(8);
});
