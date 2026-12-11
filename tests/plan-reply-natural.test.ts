// 规划表达检查使用已保存的合成方案和真实回执形状，不执行日历写入。
import {it,expect} from 'vitest';
import {formatConfirmedPlan,formatPlanPreview} from '../src/agent-api/plan-reply.js';
import type {PendingRangePlan} from '../src/state/range-plan.js';
const options={now:'2026-11-03T08:00:00+08:00',timezone:'Asia/Shanghai'};
// 预览保留估算与限制，但不显示没有限制作用的全星期清单。
function plan():PendingRangePlan{return {id:'p',createdAt:options.now,expiresAt:Date.parse(options.now)+86400000,status:'draft',startDate:'2026-11-04',endDate:'2026-11-05',tasks:[{id:'t',title:'核合同',durationMinutes:60,durationEstimated:true}],items:[{taskId:'t',title:'核合同',date:'2026-11-04',startTime:'10:00',endTime:'11:00',durationMinutes:60,partNumber:1,partCount:1}],unscheduled:[],assumptions:[],settings:{weekdays:[0,1,2,3,4,5,6]},completedCount:0};}
it.each(['核合同','整理材料','项目沟通'])('确认后展示最终具体安排：%s',title=>{const r=formatConfirmedPlan([{id:'e',title,start:'2026-11-04 11:00',end:'2026-11-04 12:00'}],[],options);for(const value of [title,'11:00','12:00','明天'])expect(r).toContain(value);expect(r).not.toContain('创建1段');});
it('确认跨日安排不隐藏结束日期',()=>{const r=formatConfirmedPlan([{id:'e',title:'跨日沟通',start:'2026-11-04 23:45',end:'2026-11-05 00:15'}],[],options);expect(r).toContain('后天');expect(r).toContain('00:15');});
it('没有创建事实时不宣称写入',()=>{expect(formatConfirmedPlan([],[],options)).not.toContain('已排进日历');});
it('预览省略星期全集并保留估算和待确认',()=>{const r=formatPlanPreview(plan(),options);expect(r).not.toContain('周日');expect(r).toContain('60分钟估计');expect(r).toMatch(/确认后再?写入/);});
it('受限星期和禁排估计保留',()=>{const p=plan();p.settings.weekdays=[1,3];p.tasks[0].excludedWindows=[{startTime:'12:00',endTime:'13:00'}];p.tasks[0].excludedWindowsEstimated=true;const r=formatPlanPreview(p,options);expect(r).toContain('周一、周三');expect(r).toContain('本方案暂拟避开12:00–13:00');});
it('未排下时提出可回答的条件选择并保留原因',()=>{const p=plan();p.items=[];p.tasks[0].preferredWindow='afternoon';p.unscheduled=[{taskId:'t',title:'核合同',reason:'下午没有60分钟空档。'}];const r=formatPlanPreview(p,options);expect(r).toContain('下午没有60分钟空档');expect(r).toContain('下午以外，还是换一天');expect(r).toContain('尚未写入日历');});
