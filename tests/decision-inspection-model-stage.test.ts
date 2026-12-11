// 完整读取后的决策必须利用本轮事实，重复检查走既有一次合同纠正，不增加读取循环。
import {it,expect} from 'vitest';
import {withDecisionInspection} from '../src/agent-api/decision-inspection.js';
import {createModelDecisionClient} from '../src/decision/model/client.js';
import type {CalendarAdapter} from '../src/calendar/action-executor.js';

it('模型重复请求检查后能在有限合同纠正内继续原修改',async()=>{
 let calls=0,reads=0;
 const client=createModelDecisionClient({model:'synthetic',transport:async request=>{
  calls++;
  if(calls>1){expect(request.messages[0].content).toContain('本轮只读检查已经完成');expect(request.messages.some(message=>message.content.includes('带原材料'))).toBe(true);}
  return {content:JSON.stringify(calls<3?{toolName:'calendar.list_events',arguments:{date:'2026-11-04',forDecision:true}}:{toolName:'calendar.update_event',arguments:{target:{kind:'event_query',date:'2026-11-04',title:'合成会面'},patch:{notes:'带原材料；核对采购问题'}}})};
 }});
 const calendar:CalendarAdapter={listEvents:async()=>{reads++;return {ok:true,data:[{id:'synthetic',title:'合成会面',start:'2026-11-04 10:00',end:'2026-11-04 11:00',notes:'带原材料'}]};},createEvent:async()=>{throw Error('不执行写入');},updateEvent:async()=>{throw Error('不执行写入');},deleteEvent:async()=>{throw Error('不执行写入');}};
 const action=await withDecisionInspection(client,{calendar}).decide({text:'给明天合成会面再记一句核对采购问题，旧备注留着。',state:{},now:'2026-11-03T08:00:00+08:00',timezone:'Asia/Shanghai'});
 expect(action).toMatchObject({type:'update_event',patch:{notes:'带原材料；核对采购问题'}});
 expect(reads).toBe(1);expect(calls).toBe(3);
});
