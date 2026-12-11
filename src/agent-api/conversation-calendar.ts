// 观察日历调用：分别保留查询覆盖、实际写入与上下文事实，供回复和续聊使用。
import {hasCompleteCalendarList} from '../calendar/read-completeness.js';
import {calendarDayInterval,calendarEventInterval} from '../calendar/time-interval.js';
import type {CalendarAdapter} from '../calendar/action-executor.js';
import type {FeishuCalendarEvent} from '../calendar/feishu/types.js';
import type {ConversationChange,ConversationQueryRecord} from '../state/conversation.js';
export type ConfirmedUpdateFields=Partial<Record<'title'|'location'|'notes'|'start'|'end',string>>;
export type ObservedWrite={kind:'create'|'update'|'delete';ok:boolean;event?:FeishuCalendarEvent;eventId?:string;beforeEvent?:FeishuCalendarEvent;defaultDuration?:boolean;changedFields?:ConfirmedUpdateFields};
// 目的由业务编排明确设置，校验查询不能冒充用户刚查看的日程列表。
export function observeConversationCalendar(calendar:CalendarAdapter,options:{now?:()=>string;purpose?:()=>ConversationQueryRecord['purpose']}={}){
 const observed=new Map<string,FeishuCalendarEvent>(),readFacts=new Map<string,FeishuCalendarEvent>(),queries:(ConversationQueryRecord&{writeCountAtRead:number})[]=[],writes:ObservedWrite[]=[];let partial=false;
 const remember=(events:FeishuCalendarEvent[])=>{for(const event of events){observed.delete(event.id);observed.set(event.id,structuredClone(event));}while(observed.size>50){observed.delete(observed.keys().next().value!);partial=true;}};
 const adapter:CalendarAdapter={
  async createEvent(input){const result=await calendar.createEvent(input);writes.push({kind:'create',ok:result.ok,...(result.ok?{event:structuredClone(result.data),eventId:result.data.id,...(!input.endTime&&input.reminderAtStart!==true&&result.data.end?{defaultDuration:true}:{})}:{})});if(result.ok)remember([result.data]);return result;},
  async listEvents(input){const query=input.date?{date:input.date}:input.range?{range:structuredClone(input.range)}:undefined;let result;for(const [id,event]of readFacts){const interval=calendarEventInterval(event),start=calendarDayInterval(input.date||input.range?.startDate||''),end=calendarDayInterval(input.date||input.range?.endDate||'');if(!interval||!start||!end||interval.startMinute<end.endMinute&&interval.endMinute>start.startMinute)readFacts.delete(id);}try{result=await calendar.listEvents(input);}catch(error){if(query)queries.push({writeCountAtRead:writes.length,query,ok:false,complete:false,readAt:options.now?.()||new Date().toISOString(),eventIds:[],purpose:options.purpose?.()||"validation",source:"calendar"});throw error;}const complete=hasCompleteCalendarList(result);if(result.ok&&!complete)partial=true;if(query){queries.push({writeCountAtRead:writes.length,query,ok:result.ok,complete,readAt:options.now?.()||new Date().toISOString(),eventIds:result.ok?result.data.map(e=>e.id):[],purpose:options.purpose?.()||'validation',source:'calendar'});if(queries.length>100){queries.shift();partial=true;}}if(result.ok){remember(result.data);if(complete)for(const event of result.data)readFacts.set(event.id,structuredClone(event));while(readFacts.size>50)readFacts.delete(readFacts.keys().next().value!);}return result;},
  async updateEvent(input){const before=readFacts.get(input.eventId);readFacts.delete(input.eventId);const result=await calendar.updateEvent(input);writes.push({kind:'update',ok:result.ok,eventId:input.eventId,...(result.ok?{event:structuredClone(result.data),changedFields:confirmedUpdateFields(input.patch,before,result.data),...(before?{beforeEvent:structuredClone(before)}:{})}:{})});if(result.ok)remember([result.data]);return result;},
  async deleteEvent(input){const before=readFacts.get(input.eventId);readFacts.delete(input.eventId);const result=await calendar.deleteEvent(input);writes.push({kind:'delete',ok:result.ok,eventId:input.eventId,...(result.ok&&before?{beforeEvent:structuredClone(before)}:{})});if(result.ok)observed.delete(input.eventId);return result;}
 };
 return {
  calendar: adapter,
  facts: () => [...observed.values()],
  verifiedFacts: () => [...readFacts.values()],
  queries: () => structuredClone(queries.map(({writeCountAtRead,...query}) => ({...query,...(writes.length>writeCountAtRead?{beforeWrite:true}:{})}))),
  writes: () => structuredClone(writes),
  changes: () => structuredClone(writes.flatMap<ConversationChange>(write => {
    if (!write.ok) return [];
    if (write.kind === 'create' && write.event) return [{ kind:'create', after:write.event }];
    if (write.kind === 'update' && write.beforeEvent && write.event && write.beforeEvent.id === write.event.id)
      return [{ kind:'update', before:write.beforeEvent, after:write.event }];
    return write.kind === 'delete' && write.beforeEvent ? [{ kind:'delete', before:write.beforeEvent }] : [];
  })),
  partial: () => partial,
 };
}

// 修改回执只引用供应商实际返回且与本次字段一致的结果，不从未确认参数补造成功。
function confirmedUpdateFields(patch:Partial<import('../contract/index.js').EventDraft>,before:FeishuCalendarEvent|undefined,event:FeishuCalendarEvent):ConfirmedUpdateFields{
 const result:ConfirmedUpdateFields={};
 for(const field of ['title','location','notes'] as const){const value=event[field];if(typeof patch[field]==='string'&&typeof value==='string'&&value===patch[field]&&value!==before?.[field])result[field]=value;}
 if((patch.date!==undefined||patch.startTime!==undefined)&&event.start!==before?.start)result.start=event.start;
 if((patch.endDate!==undefined||patch.endTime!==undefined)&&event.end!==undefined&&event.end!==before?.end)result.end=event.end;
 return result;
}
