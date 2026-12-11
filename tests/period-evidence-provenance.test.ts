// 验证钟点和时段分别有原文依据，且补日期时仍可继承同一事项的已校验时刻。
import {describe,it,expect}from'vitest';
import {createShortTermStateStore}from'../src/state/index.js';
import {createControlledShadowRoute}from'../src/agent-api/controlled-shadow-route.js';
import {createModelDecisionClient}from'../src/decision/model/client.js';
import type{CalendarAdapter}from'../src/calendar/action-executor.js';
describe('分次补全的时间来源',()=>{
 for(const [title,clock,hour]of [['合成单据','03:15',15],['合成资料','02:00',14],['合成清单','04:30',16]]as const){
  it(title+'先钟点再时段后日期仍同一项',async()=>{
   const state=createShortTermStateStore(),writes:unknown[]=[];let n=0;
   const client=createModelDecisionClient({model:'test',transport:async()=>{n++;const continuationId=state.snapshot().conversation_context?.pending[0]?.id;return{content:JSON.stringify(n===1?{toolName:'assistant.clarify',arguments:{missing:['date','timePeriod'],createDraft:{title,unqualifiedStartTime:clock,startTimeEvidence:clock,durationMinutes:30}}}:n===2?{toolName:'assistant.clarify',arguments:{continuationId,missing:['date'],createDraft:{startTime:hour+clock.slice(2),startTimeEvidence:'下午'}}}:{toolName:'calendar.create_event',arguments:{continuationId,date:'2026-11-05'}})};}});
   const calendar:CalendarAdapter={listEvents:async()=>({ok:true,data:[]}),createEvent:async e=>{writes.push(e);return{ok:true,data:{id:'event',title:e.title,start:e.date+' '+e.startTime,end:(e.endDate||e.date)+' '+e.endTime}}},updateEvent:async()=>{throw Error('不允许改');},deleteEvent:async()=>{throw Error('不允许删');}};
   const route=createControlledShadowRoute({expectedSecret:'test',state,calendar,now:'2026-11-03T08:00:00+08:00',decisionClient:{decide:client.decide}});
   expect((await route({secret:'test',messageId:'a',text:clock+' '+title+'半小时，日期待定'})).ok).toBe(true);
   expect((await route({secret:'test',messageId:'b',text:'下午'})).ok).toBe(true);
   expect(state.snapshot().conversation_context?.pending).toHaveLength(1);expect(writes).toHaveLength(0);
   expect((await route({secret:'test',messageId:'c',text:'后天'})).ok).toBe(true);
   expect(writes).toHaveLength(1);expect(writes[0]).toMatchObject({title,date:'2026-11-05',startTime:hour+clock.slice(2)});
  });
 }
});
