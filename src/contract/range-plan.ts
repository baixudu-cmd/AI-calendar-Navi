import {normalizeBeforeEvent} from './before-event.js';
// 多日规划工具的参数合同：模型负责理解要求，程序只校验范围、字段与已引用任务的修改形状。
import {normalizeTimeBounds} from '../scheduler/time-bounds.js';
import {normalizeTodoNotes} from './todo-notes.js';
import {normalizeExcludedWindows} from '../scheduler/excluded-windows.js';
import type {RangePlanTask} from '../scheduler/range-planner.js';
import {normalizeRangeTask,normalizePlanSettings,type PendingRangePlan} from '../state/range-plan.js';
import {CALENDAR_CAPABILITIES} from '../config/calendar-capabilities.js';
export type RangePlanningAction={type:'plan_range';startDate:string;endDate:string;tasks?:RangePlanTask[];contextRef?:'pending_plan';taskChanges?:Array<Omit<Partial<RangePlanTask>,'deadline'|'preferredDate'|'preferredWindow'|'startTime'|'preferredEndTime'>&{id:string;preferredEndTime?:string|null;startTime?:string|null;startTimeEvidence?:string;deadline?:string|null;preferredDate?:string|null;preferredWindow?:RangePlanTask['preferredWindow']|null}>;settings?:PendingRangePlan['settings']};
export type RangeConfirmAction={type:'confirm_plan';planId:string;confirmed:boolean;taskChanges?:Array<{id:string;startTime:string;startTimeEvidence:string;preferredDate?:string}>};
export type RangeAction=RangePlanningAction|RangeConfirmAction;
// 新规划或续改都需要明确范围；非法参数不能进入日历读取或确认流程。
export function normalizeRangeAction(type:'plan_range'|'confirm_plan',value:unknown):{ok:true;action:RangeAction}|{ok:false;message:string}{
  if(!record(value))return fail('规划参数无效。');
  if(type==='confirm_plan'){
   if(typeof value.planId!=='string'||!/^plan:[A-Za-z0-9-]{1,100}$/.test(value.planId)||typeof value.confirmed!=='boolean'||Object.keys(value).some(k=>!['type','planId','confirmed','taskChanges'].includes(k)))return fail('确认需要当前方案编号和明确的确认或取消。');
   if(value.taskChanges!==undefined&&(!value.confirmed||!Array.isArray(value.taskChanges)||!value.taskChanges.length||value.taskChanges.length>20||value.taskChanges.some((c:any)=>!record(c)||!c.id||typeof c.id!=='string'||Object.keys(c).some(k=>!['id','startTime','startTimeEvidence','preferredDate'].includes(k))||!clock(c.startTime)||typeof c.startTimeEvidence!=='string'||!c.startTimeEvidence.trim()||c.startTimeEvidence.length>300||c.preferredDate!==undefined&&!date(c.preferredDate))||new Set(value.taskChanges.map((c:any)=>c.id)).size!==value.taskChanges.length))return fail('确认调整需要真实任务编号和本轮明确的具体时刻证据。');
   return {ok:true,action:{type,planId:value.planId,confirmed:value.confirmed,...(value.taskChanges?{taskChanges:value.taskChanges}:{})}};
  }
  if(Object.keys(value).some(k=>!['type','startDate','endDate','tasks','contextRef','taskChanges','settings'].includes(k)))return fail('规划只接受日期范围、任务和工作时段，不能携带写入动作。');
  if(!date(value.startDate)||!date(value.endDate)||value.endDate<value.startDate||Date.parse(value.endDate)-Date.parse(value.startDate)>(CALENDAR_CAPABILITIES.maxPlanDays-1)*86400000)return fail('规划需要有效日期范围，一次最多7天。');
  if(value.contextRef!==undefined&&value.contextRef!=='pending_plan')return fail('只能续改当前待确认方案。');
  const settings=normalizePlanSettings(value.settings);if(!settings)return fail('工作时段或缓冲参数无效。');
  let tasks:RangePlanTask[]|undefined;
  if(value.tasks!==undefined){if(!Array.isArray(value.tasks)||value.tasks.length>CALENDAR_CAPABILITIES.maxPlanTasks)return fail('一次最多规划20项任务，不能静默丢项。');tasks=[];const ids=new Set<string>();for(const [index,item]of value.tasks.entries()){const task=normalizeRangeTask(record(item)?{...item,id:item.id||`task:${index+1}`}:{ });if(!task||ids.has(task.id))return fail('每项任务需要不同编号、明确标题和预计用时。');ids.add(task.id);tasks.push(task);}}
  let taskChanges:RangePlanningAction['taskChanges'];
  if(value.taskChanges!==undefined){if(value.contextRef!=='pending_plan'||!Array.isArray(value.taskChanges)||!value.taskChanges.length||value.taskChanges.length>20)return fail('修改任务需要引用当前方案。');taskChanges=[];const allowed=new Set(['id','startTime','startTimeEvidence','title','durationMinutes','priority','deadline','preferredDate','preferredWindow','splitAllowed','minBlockMinutes','location','notes','reminderMinutes','reminderAtStart','durationEstimated','excludedWindows','excludedWindowsEstimated','preferredStartTime','preferredEndTime','beforeEvent']);for(const item of value.taskChanges){if(!record(item)||typeof item.id!=='string'||!item.id||Object.keys(item).some(k=>!allowed.has(k)))return fail('任务修改参数无效。');if(item.beforeEvent!==undefined&&!normalizeBeforeEvent(item.beforeEvent))return fail('会前准备只接受会议名称、日期和地点。');if(!normalizeTimeBounds(item,true))return fail('可安排时间窗口无效。');if(!normalizeTodoNotes(item))return fail('事项备注需要2000字以内的文字。');if(item.excludedWindows!==undefined&&!normalizeExcludedWindows(item.excludedWindows)||item.excludedWindowsEstimated!==undefined&&typeof item.excludedWindowsEstimated!=='boolean')return fail('禁排时段需要最多8段当天有效的起止时刻。');if(item.startTime!==undefined&&item.startTime!==null&&!clock(item.startTime))return fail('指定开始时刻无效。');taskChanges.push({...item,id:item.id});}}
  return {ok:true,action:{type,startDate:value.startDate,endDate:value.endDate,...(tasks?{tasks}:{}),...(value.contextRef?{contextRef:value.contextRef}:{}),...(taskChanges?{taskChanges}:{}),...(value.settings?{settings}: {})}};
}
// 验证真实日期，不按自然语言决定用户意图。
function date(value:unknown):value is string{return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;}
// 普通对象只用作参数容器。
function record(value:unknown):value is Record<string,any>{return typeof value==='object'&&value!==null&&!Array.isArray(value);}
// 固定失败合同不返回模型原文。
function fail(message:string):{ok:false;message:string}{return {ok:false,message};}

// 固定开始时刻不能用粗时段或无效时间替代。
function clock(value:unknown):value is string{return typeof value==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);}
