// 不完整日历不能触发目标修改或批量删除确认，全部使用内存替身。
import {describe,it,expect} from 'vitest';
import {resolveExecutableAction} from '../src/agent-api/update-flow.js';
import {resolvePendingBatchDelete} from '../src/agent-api/delete-flow.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {contextEventRef} from '../src/state/business-resolution.js';
const day='2026-11-04',now='2026-11-03T08:00:00+08:00',event={id:'partial-event',title:'合成事项',start:day+' 10:00',end:day+' 11:00'};
// 三类不完整回执都可能仍带目标事实，不能因恰好找到目标就继续。
function response(kind:string){return kind==='partial'?{ok:true,data:[event],partial:true}:kind==='incomplete'?{ok:true,data:[event],complete:false}:{ok:true,data:null};}
describe('日历读取不完整时保留目标与确认边界',()=>{
 it.each(['partial','incomplete','invalid'])('上下文目标读取%s时不修改、不覆盖已有选择',async kind=>{
  const state=createShortTermStateStore({last_event:{eventId:event.id,title:event.title,date:day,startTime:'10:00'}}),before=state.snapshot();let reads=0;
  const calendar:any={listEvents:async()=>{reads++;return response(kind);},updateEvent:async()=>{throw Error('不应写入');}};
  const result=await resolveExecutableAction({type:'update_event',target:{kind:'context_event',ref:contextEventRef(event.id)},patch:{startTime:'15:00'}},state,calendar,now);
  expect(result.ok).toBe(false);if(!result.ok)expect(result.message).toContain('完整');expect(reads).toBe(1);expect(state.snapshot()).toEqual(before);
 });
 it.each(['partial','incomplete','invalid'])('last_event读取%s时不套用旧时长继续修改',async kind=>{
  const state=createShortTermStateStore({last_event:{eventId:event.id,title:event.title,date:day,startTime:'10:00'}}),before=state.snapshot();let reads=0;
  const calendar:any={listEvents:async()=>{reads++;return response(kind);},updateEvent:async()=>{throw Error('不应写入');}};
  const result=await resolveExecutableAction({type:'update_event',target:{kind:'last_event',eventId:event.id},patch:{startTime:'15:00'}},state,calendar,now);
  expect(result.ok).toBe(false);if(!result.ok)expect(result.message).toContain('完整');expect(reads).toBe(1);expect(state.snapshot()).toEqual(before);
 });
 it.each(['partial','incomplete','invalid'])('批删读取%s时不能建立部分清单并声称全部',async kind=>{
  let reads=0;const calendar:any={listEvents:async()=>{reads++;return response(kind);},deleteEvent:async()=>{throw Error('不应删除');}};
  const result=await resolvePendingBatchDelete({date:day},calendar);expect(result.ok).toBe(false);if(!result.ok)expect(result.message).toContain('没有建立删除确认');expect(reads).toBe(1);expect(result).not.toHaveProperty('pendingDelete');
 });
});
