// 日程修改与微信提醒保存成功后才展示提醒结果，普通改名不附加提醒确认。
import {it,expect} from 'vitest';
import {reminderChangeReply} from '../src/agent-api/reminder-change-reply.js';
import type {CalendarAction} from '../src/contract/index.js';

for(const [patch,expected] of [[{reminderMinutes:0},'已关闭'],[{reminderMinutes:[10,30]},'10、30分钟'],[{reminderAtStart:true},'到点提醒']] as const){
 it('只确认实际保存的提醒 '+JSON.stringify(patch),()=>{
  const action={type:'update_event',target:{kind:'last_event',eventId:'synthetic'},patch:structuredClone(patch)} as CalendarAction;
  expect(reminderChangeReply(action,true)).toContain(expected);
  expect(reminderChangeReply(action,false)).toBeUndefined();
 });
}
it('普通改名不声称改了提醒',()=>expect(reminderChangeReply({type:'update_event',target:{kind:'last_event',eventId:'synthetic'},patch:{title:'新标题'}},true)).toBeUndefined());
