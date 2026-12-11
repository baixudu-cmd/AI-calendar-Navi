// 会前准备依赖只描述现有会议，不包含任何修改已有日历的权限。
import {calendarDayInterval} from '../calendar/time-interval.js';
export type BeforeEventDependency={title:string;date?:string;location?:string};
export type BeforeEventBinding={taskId:string;eventId:string;date:string;startTime:string};
// 模型只提供有界名称、日期和地点，不能伪造服务端绑定或执行动作。
export function normalizeBeforeEvent(value:unknown):BeforeEventDependency|undefined{
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const v=value as Record<string,unknown>;
 if(Object.keys(v).some(key=>!['title','date','location'].includes(key))||typeof v.title!=='string'||!v.title.trim()||v.title.length>500||v.date!==undefined&&(typeof v.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v.date)||!calendarDayInterval(v.date))||v.location!==undefined&&(typeof v.location!=='string'||!v.location.trim()||v.location.length>2000))return;
 return {title:v.title.trim(),...(typeof v.date==='string'?{date:v.date}:{}),...(typeof v.location==='string'?{location:v.location.trim()}:{})};
}
// 重启只恢复与真实任务关联的绑定事实；非法绑定令整份方案失效，避免换场确认。
export function normalizeBeforeEventBindings(value:unknown,taskIds:Set<string>):BeforeEventBinding[]|undefined{
 if(!Array.isArray(value)||value.length>20)return;
 const result:BeforeEventBinding[]=[],seen=new Set<string>();
 for(const v of value){if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(key=>!['taskId','eventId','date','startTime'].includes(key))||!taskIds.has(v.taskId)||seen.has(v.taskId)||typeof v.eventId!=='string'||!v.eventId||v.eventId.length>500||typeof v.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v.date)||!calendarDayInterval(v.date)||typeof v.startTime!=='string'||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v.startTime))return;seen.add(v.taskId);result.push({taskId:v.taskId,eventId:v.eventId,date:v.date,startTime:v.startTime});}
 return result;
}
