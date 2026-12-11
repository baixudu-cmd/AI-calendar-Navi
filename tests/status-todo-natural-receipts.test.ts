// 总览与待办回执只读取合成保存状态，不改候选顺序、不触发日历或提醒操作。
import {expect,it} from 'vitest';
import {buildStatusOverview} from '../src/status-overview/index.js';
import {executeTodoInboxAction} from '../src/agent-api/todo-inbox.js';
import {formatTodoUpdateReply} from '../src/agent-api/todo-update-reply.js';
import {createShortTermStateStore} from '../src/state/index.js';
import type {SeedLiteItem} from '../src/seed-lite/index.js';

const date='2026-11-04';
// 组内编号依照保存顺序，三个候选使用非连续编号以防展示层擅自重排。
function fixture(){return createShortTermStateStore({pending_schedule:{date,options:[{optionNumber:1,items:[{itemNumber:1,title:'校对合同',date,startTime:'14:00',endTime:'14:30',durationMinutes:30}]},{optionNumber:3,items:[{itemNumber:1,title:'校对合同',date,startTime:'15:00',endTime:'15:30',durationMinutes:30}]},{optionNumber:5,items:[{itemNumber:1,title:'校对合同',date,startTime:'16:00',endTime:'16:30',durationMinutes:30}]}]},seed_items:[{seedId:'seed_a',title:'准备材料',deadline:'2026-11-06',durationMinutes:45},{seedId:'seed_b',title:'整理票据',targetDate:date},{seedId:'seed_c',title:'取快递',reminderAt:date+' 17:00'}]});}

it.each(['校对合同','准备报价','核对票据'])('总览展示所有互斥候选及完整真实起止：%s',title=>{
 const state=fixture(),before=JSON.stringify(state.snapshot());const snapshot=structuredClone(state.snapshot());for(const option of snapshot.pending_schedule!.options)option.items[0].title=title;
 const reply=buildStatusOverview({state:snapshot,today:'2026-11-03'});for(const time of ['14:00–14:30','15:00–15:30','16:00–16:30'])expect(reply).toContain(time);
 for(const value of ['3个互斥候选','未写入日历','30分钟','待安排','待提醒','待推进','1. '+title,'3. '+title,'5. '+title])expect(reply).toContain(value);
 for(const value of ['帮你盯着','下一步：','可以说','已创建','已新增'])expect(reply).not.toContain(value);expect(JSON.stringify(state.snapshot())).toBe(before);
});
it('旧候选没有结束时刻时不推算，跨日起止保留实际结束日期',()=>{
 const state=fixture().snapshot();state.pending_schedule!.options[0].items[0].endTime=undefined;const item=state.pending_schedule!.options[1].items[0];item.startTime='23:45';item.endDate='2026-11-05';item.endTime='00:15';
 const reply=buildStatusOverview({state});expect(reply).toContain('结束时间未记录');expect(reply).toContain('23:45–2026-11-05 00:15');
});
it.each(['draft','uncertain','executing'] as const)('多日方案保持真实确认或未知状态：%s',status=>{
 const state=createShortTermStateStore({pending_plan:{id:'plan:1',createdAt:'2026-11-03T00:00:00Z',expiresAt:1793836800000,status,startDate:date,endDate:date,tasks:[{id:'task:1',title:'材料复核',durationMinutes:30}],items:[{taskId:'task:1',title:'材料复核',date,startTime:'10:00',endTime:'10:30',durationMinutes:30,partNumber:1,partCount:1}],unscheduled:[],assumptions:[],settings:{},completedCount:status==='draft'?0:1}}).snapshot();
 const reply=buildStatusOverview({state});if(status==='draft'){expect(reply).toContain('10:00–10:30');expect(reply).toContain('尚未写入日历');}else{expect(reply).toContain('执行结果待核对');expect(reply).toContain('勿重复提交');expect(reply).not.toContain('任选');}
});
it.each(['2026-11-06','2026-11-13','2026-11-20'])('待办更新明确显示实际保存的截止日期：%s',deadline=>{
 const before:SeedLiteItem={seedId:'seed_1',title:'整理资料'};expect(formatTodoUpdateReply([before],[{...before,deadline}],{deadline})).toContain('截止日期改为'+deadline);
});
it.each(['带原件','只带扫描件',''])('待办更新明确显示保存的备注与清空：%j',notes=>{
 const before:SeedLiteItem={seedId:'seed_1',title:'整理资料',notes:'旧备注'},after={...before,...(notes?{notes}:{})};if(!notes)delete after.notes;
 const reply=formatTodoUpdateReply([before],[after],{notes});expect(reply).toContain(notes?'备注改为“'+notes+'”':'已清空备注');
});
it('内存待办执行回执同时显示日期、用时与截止清除，状态仍由原流程更新',async()=>{
 const state=createShortTermStateStore({seed_items:[{seedId:'seed_1',title:'整理资料',deadline:'2026-11-05'}]});const result=await executeTodoInboxAction({type:'manage_todos',operation:'update',target:{seedId:'seed_1'},patch:{targetDate:date,durationMinutes:45,deadline:null}},undefined,state);
 expect(result.ok).toBe(true);for(const value of ['处理日期改为'+date,'用时改为45分钟','已清除截止日期'])expect(result.reply).toContain(value);expect(state.snapshot().seed_items?.[0]).toMatchObject({targetDate:date,durationMinutes:45});expect(state.snapshot().seed_items?.[0]).not.toHaveProperty('deadline');
});
it('来源没有返回保存字段时只报告待核对，不从请求补写成功值',async()=>{
 const original={seedId:'seed_1',title:'整理资料'},state=createShortTermStateStore();const source:any={list:async()=>[original],update:async()=>[original]};const result=await executeTodoInboxAction({type:'manage_todos',operation:'update',target:{seedId:'seed_1'},patch:{deadline:'2026-11-06',durationMinutes:45,notes:'带原件'}},source,state);
 expect(result.reply).toContain('截止日期、用时、备注的修改结果还未核对');for(const value of ['截止日期改为2026-11-06','用时改为45分钟','备注改为“带原件”','已更新待推进'])expect(result.reply).not.toContain(value);
});
it('来源没有返回目标对象时不伪造更新后的待办',async()=>{
 const original={seedId:'seed_1',title:'整理资料'},source:any={list:async()=>[original],update:async()=>[]},state=createShortTermStateStore();const result=await executeTodoInboxAction({type:'manage_todos',operation:'update',target:{seedId:'seed_1'},patch:{deadline:'2026-11-06'}},source,state);
 expect(result.reply).toContain('没有读到更新后的事项');expect(result.reply).not.toContain('截止日期改为');expect(result.reply).not.toContain('已更新待推进');
});

it.each(['hold','review'] as const)('总览沿用暂存或查看模式，不重新催问时间：%s',responseMode=>{
 const state=createShortTermStateStore({pending_clarification:{question:'几点',missing:['startTime'],responseMode,createDraft:{title:'准备路演',date}}}).snapshot();const reply=buildStatusOverview({state});expect(reply).toContain('准备路演');expect(reply).not.toContain('几点开始');expect(reply).not.toContain('下一步');
});
