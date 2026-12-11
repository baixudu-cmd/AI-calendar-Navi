// 禁排约束与周末默认只使用内存日历；覆盖工具、规划、恢复和确认全过程。
import {expect,it} from 'vitest';
import {planRange,type RangePlanTask} from '../src/scheduler/range-planner.js';
import {normalizeExcludedWindows,overlapsExcludedWindows} from '../src/scheduler/excluded-windows.js';
import {proposeRangePlan,confirmRangePlan} from '../src/agent-api/range-planning.js';
import {applyConfirmedPlanTimes} from '../src/agent-api/plan-time-adjustment.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {normalizeRangeTask} from '../src/state/range-plan.js';
import {validateToolCall} from '../src/tool-contract/index.js';

const now='2026-10-30T08:00:00+08:00',date='2026-11-02';
const variants=[
  {startTime:'12:00',endTime:'13:00'},
  {startTime:'12:00',endTime:'13:30'},
  {startTime:'12:00',endTime:'14:00'},
];
// 每轮构造独立状态，写入只收集到本地数组。
function fixture(){
  const state=createShortTermStateStore(),events:any[]=[],created:any[]=[];
  const calendar:any={listEvents:async()=>({ok:true,data:events})};
  const execute=async(event:any)=>{created.push(event);return {ok:true,calendarChanged:true,actionType:'create_event',requestId:'test',reply:'已创建'};};
  return {state,calendar,events,created,execute};
}
// 预览保留传入任务与设置，避免测试依赖真实时间或日历。
async function preview(f:ReturnType<typeof fixture>,task:RangePlanTask,settings:any={}){
  return proposeRangePlan({...f,now,action:{type:'plan_range',startDate:date,endDate:date,tasks:[task],settings:{bufferMinutes:0,...settings}}});
}
// 为不同业务标题复用相同时间约束，验证排期不依赖备注里的中文关键词。
function task(window=variants[0]):RangePlanTask{return {id:'contract',title:'核合同',durationMinutes:30,preferredWindow:'afternoon',excludedWindows:[window]};}

it.each(variants)('下午任务每日避开结构化窗口：%j',window=>{
  const result=planRange({startDate:date,endDate:'2026-11-03',events:[],bufferMinutes:0,tasks:[task(window),{...task(window),id:'second',preferredDate:'2026-11-03',title:'另一天工作',notes:'普通备注'}]});
  expect(result.items).toHaveLength(2);
  expect(result.items.map(item=>item.startTime)).toEqual([window.endTime,window.endTime]);
  expect(result.items.map(item=>item.date)).toEqual([date,'2026-11-03']);
});

it.each(variants)('新增占用与禁排窗口叠加后只使用剩余空档：%j',window=>{
  const result=planRange({startDate:date,endDate:date,bufferMinutes:0,events:[{id:'busy',title:'会议',start:date+' '+window.endTime,end:date+' 15:00'}],tasks:[task(window)]});
  expect(result.items[0].startTime).toBe('15:00');
  const blocked=planRange({startDate:date,endDate:date,bufferMinutes:0,events:[{id:'busy',title:'会议',start:date+' '+window.endTime,end:date+' 18:00'}],tasks:[task(window)]});
  expect(blocked.items).toHaveLength(0);expect(blocked.unscheduled[0].reason).toContain('禁排');
});

it.each(variants)('分段逐段扣除禁排时段并保留总用时：%j',window=>{
  const result=planRange({startDate:date,endDate:date,workStart:'11:00',workEnd:'16:00',bufferMinutes:0,events:[],tasks:[{...task(window),durationMinutes:180,preferredWindow:undefined,splitAllowed:true,minBlockMinutes:30}]});
  expect(result.items).toHaveLength(2);expect(result.items.reduce((sum,item)=>sum+item.durationMinutes,0)).toBe(180);
  expect(result.items.every(item=>!overlapsExcludedWindows(item.startTime,item.endTime,[window]))).toBe(true);
  expect(result.items[0].endTime).toBe('12:00');expect(result.items[1].startTime).toBe(window.endTime);
});

it.each(variants)('固定开始落入禁排时段时，完整及可拆任务都不能晚开：%j',window=>{
  for(const splitAllowed of [false,true]){
    const result=planRange({startDate:date,endDate:date,bufferMinutes:0,events:[],tasks:[{...task(window),startTime:'12:00',durationMinutes:180,splitAllowed}]});
    expect(result.items).toHaveLength(0);expect(result.unscheduled).toHaveLength(1);
  }
});

it.each(variants)('暂拟窗口经过JSON恢复后仍阻止确认越界：%j',async window=>{
  const f=fixture(),reply=await preview(f,{...task(window),excludedWindowsEstimated:true});
  expect(reply.reply).toContain('本方案暂拟避开'+window.startTime+'–'+window.endTime);
  const restored=createShortTermStateStore(JSON.parse(JSON.stringify(f.state.snapshot()))),plan=restored.snapshot().pending_plan!;
  expect(plan.tasks[0].excludedWindows).toEqual([window]);expect(plan.tasks[0].excludedWindowsEstimated).toBe(true);
  restored.update({pending_plan:{...plan,items:[{...plan.items[0],startTime:'12:00',endTime:'12:30'}]}});
  const result=await confirmRangePlan({...f,state:restored,now,save:async()=>{},action:{type:'confirm_plan',planId:plan.id,confirmed:true}});
  expect(result.ok).toBe(false);expect(result.reply).toContain('禁排');expect(f.created).toHaveLength(0);
});

it.each(variants)('精确改时与确认改时都不能绕过禁排区间：%j',async window=>{
  const f=fixture();await preview(f,task(window));const plan=f.state.snapshot().pending_plan!;
  const change={id:'contract',startTime:'12:00',startTimeEvidence:'合同改到12:00'};
  const adjusted=applyConfirmedPlanTimes(plan,[change]);expect(adjusted.ok).toBe(false);
  const result=await confirmRangePlan({...f,now,save:async()=>{},action:{type:'confirm_plan',planId:plan.id,confirmed:true,taskChanges:[change]}});
  expect(result.ok).toBe(false);expect(f.created).toHaveLength(0);expect(f.state.snapshot().pending_plan!.items).toEqual(plan.items);
});

it.each(variants)('合法确认仍能创建避开禁排时段的完整任务：%j',async window=>{
  const f=fixture();await preview(f,task(window));
  const result=await confirmRangePlan({...f,now,save:async()=>{},action:{type:'confirm_plan',planId:f.state.snapshot().pending_plan!.id,confirmed:true}});
  expect(result.ok).toBe(true);expect(f.created).toHaveLength(1);expect(f.created[0].startTime).toBe(window.endTime);
});

it.each([
  [{startTime:'12:00',endTime:'12:00'}],
  [{startTime:'13:00',endTime:'12:00'}],
  [{startTime:'24:00',endTime:'25:00'}],
  [{startTime:'9:00',endTime:'10:00'}],
  [{startTime:'12:60',endTime:'14:00'}],
  [{startTime:'12:00',endTime:'13:00',notes:'附带字段'}],
  Array.from({length:9},()=>variants[0]),null,'12点到13点',
].map(windows=>({windows})))('非法禁排窗口在工具、任务与纯规划入口均拒绝：%j',({windows})=>{
  const raw={...task(),excludedWindows:windows};
  expect(normalizeExcludedWindows(windows)).toBeUndefined();expect(normalizeRangeTask(raw)).toBeUndefined();
  expect(validateToolCall({toolName:'calendar.plan_range',arguments:{startDate:date,endDate:date,tasks:[raw]}}).ok).toBe(false);
  expect(validateToolCall({toolName:'calendar.plan_range',arguments:{startDate:date,endDate:date,contextRef:'pending_plan',taskChanges:[{id:'contract',excludedWindows:windows}]}}).ok).toBe(false);
  expect(planRange({startDate:date,endDate:date,events:[],tasks:[raw as any]}).items).toHaveLength(0);
});

it.each(['true',null,1])('暂拟标记必须为布尔值：%j',estimated=>{
  expect(normalizeRangeTask({...task(),excludedWindowsEstimated:estimated})).toBeUndefined();
  expect(validateToolCall({toolName:'calendar.plan_range',arguments:{startDate:date,endDate:date,contextRef:'pending_plan',taskChanges:[{id:'contract',excludedWindowsEstimated:estimated}]}}).ok).toBe(false);
});

it.each(variants)('续改空数组明确解除限制并移除旧暂拟标记：%j',async window=>{
  const f=fixture();await preview(f,{...task(window),excludedWindowsEstimated:true});
  const result=await proposeRangePlan({...f,now,action:{type:'plan_range',startDate:date,endDate:date,contextRef:'pending_plan',taskChanges:[{id:'contract',excludedWindows:[]}]}});
  const plan=f.state.snapshot().pending_plan!;
  expect(result.ok).toBe(true);expect(plan.tasks[0].excludedWindows).toEqual([]);expect(plan.tasks[0].excludedWindowsEstimated).toBeUndefined();expect(plan.items[0].startTime).toBe('12:00');
});

it.each(variants)('续改其他字段保留禁排与暂拟标记：%j',async window=>{
  const f=fixture();await preview(f,{...task(window),excludedWindowsEstimated:true});
  await proposeRangePlan({...f,now,action:{type:'plan_range',startDate:date,endDate:date,contextRef:'pending_plan',taskChanges:[{id:'contract',durationMinutes:45}]}});
  const plan=f.state.snapshot().pending_plan!;expect(plan.tasks[0].excludedWindows).toEqual([window]);expect(plan.tasks[0].excludedWindowsEstimated).toBe(true);expect(plan.items[0].startTime).toBe(window.endTime);
});

it('禁排只影响所属任务，明确窗口不展示暂拟，边界允许相接',async()=>{
  const f=fixture();const reply=await preview(f,{...task(),excludedWindowsEstimated:false});
  expect(reply.reply).toContain('避开12:00–13:00');expect(reply.reply).not.toContain('本方案暂拟');
  const result=planRange({startDate:date,endDate:date,events:[],bufferMinutes:0,tasks:[task(),{id:'other',title:'其他任务',durationMinutes:30,preferredWindow:'afternoon'}]});
  expect(result.items.find(item=>item.taskId==='other')!.startTime).toBe('12:00');
  expect(overlapsExcludedWindows('11:30','12:00',variants)).toBe(false);expect(overlapsExcludedWindows('14:00','14:30',variants)).toBe(false);
});

it.each([
  {startDate:'2026-11-07',endDate:'2026-11-07',preferredDate:'2026-11-07'},
  {startDate:'2026-11-07',endDate:'2026-11-08',preferredDate:'2026-11-08'},
  {startDate:'2026-11-06',endDate:'2026-11-08',preferredDate:'2026-11-07'},
])('API未指定星期时允许整个请求范围：%j',async range=>{
  const f=fixture();await proposeRangePlan({...f,now,action:{type:'plan_range',startDate:range.startDate,endDate:range.endDate,tasks:[{id:'weekend',title:'周末事项',durationMinutes:30,preferredDate:range.preferredDate}]}});
  const plan=f.state.snapshot().pending_plan!;expect(plan.settings.weekdays).toEqual([0,1,2,3,4,5,6]);expect(plan.items[0].date).toBe(range.preferredDate);
});

it.each([[1,2,3,4,5],[6],[0]].map(weekdays=>({weekdays})))('API保留用户明确及续改继承的星期限制：%j',async ({weekdays})=>{
  const f=fixture();await proposeRangePlan({...f,now,action:{type:'plan_range',startDate:'2026-11-06',endDate:'2026-11-08',settings:{weekdays},tasks:[{id:'work',title:'工作',durationMinutes:30}]}});
  await proposeRangePlan({...f,now,action:{type:'plan_range',startDate:'2026-11-06',endDate:'2026-11-08',contextRef:'pending_plan',taskChanges:[{id:'work',durationMinutes:45}]}});
  const plan=f.state.snapshot().pending_plan!;expect(plan.settings.weekdays).toEqual(weekdays);expect(weekdays).toContain(new Date(plan.items[0].date+'T00:00:00Z').getUTCDay());
});
