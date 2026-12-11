// 变更前后事实只来自隔离日历的真实读取和写入回执，历史引用不能授予当前占用或写入权限。
import {expect,it} from 'vitest';
import {observeConversationCalendar} from '../src/agent-api/conversation-calendar.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {recordConversationTurn,buildConversationContext,conversationChangesOf} from '../src/state/conversation.js';
import {projectDialogueFacts} from '../src/dialogue/reply-facts.js';
import {composeDialogueReply,type DialogueReplyInput} from '../src/dialogue/reply.js';

const date='2026-11-04',now='2026-11-03T08:00:00+08:00';
// 写入回执从克隆对象返回，避免测试代码的共享引用遮盖原快照被覆盖的问题。
function calendarFixture(start='10:00',notes:string|null='带合同'){
 let current:any={id:'meeting:online',title:'项目同步',start:date+' '+start,end:date+' 11:00',location:'腾讯会议',...(typeof notes==='string'?{notes}:{})};let reads=0;
 const source:any={listEvents:async()=>{reads++;return {ok:true,data:current?[structuredClone(current)]:[]};},updateEvent:async(input:any)=>{const patch=input.patch;current={...current,...(patch.notes!==undefined?{notes:patch.notes}:{}),...(patch.startTime?{start:date+' '+patch.startTime}:{}),...(patch.endTime?{end:date+' '+patch.endTime}:{})};return {ok:true,data:structuredClone(current)};},createEvent:async()=>({ok:true,data:structuredClone(current)}),deleteEvent:async()=>{current=undefined;return {ok:true,data:{id:'meeting:online'}};}};
 return {observed:observeConversationCalendar(source),get reads(){return reads;},clear(){current=undefined;}};
}
// 模拟服务端收尾，不从用户要求反推出供应商未返回的旧值。
function record(f:ReturnType<typeof calendarFixture>,state=createShortTermStateStore(),id='turn:update'){
 recordConversationTurn({state,id,text:'把腾讯会议那场改到下午3点',now,action:{type:'update_event',target:{kind:'last_event',eventId:'meeting:online'},patch:{startTime:'15:00',endTime:'16:00'}},result:{ok:true,calendarChanged:true,actionType:'update_event',requestId:id,reply:'已改到15点。'},facts:f.observed.facts(),changes:f.observed.changes()});return state;
}
// 后续纯讨论不提供本轮日历，让历史快照独立证明原来几点及改了哪场。
function discussion(state:ReturnType<typeof createShortTermStateStore>):DialogueReplyInput{return {request:'原来几点来着，改的是腾讯会议那场吧？',now,timezone:'Asia/Shanghai',actionTypes:['conversation_reply'],operations:[{id:'turn:question',type:'conversation_reply',ok:true,calendarChanged:false,reply:''}],events:[],writes:[],queries:[],todos:[],state:state.snapshot(),fallbackReply:'暂时没有可核对的历史。'};}

it.each(['10:00','09:30','10:30'])('修改后重启仍保留真实原时刻：%s',async start=>{
 const f=calendarFixture(start);await f.observed.calendar.listEvents({date});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{startTime:'15:00',endTime:'16:00'}});
 const state=record(f),reopened=createShortTermStateStore(JSON.parse(JSON.stringify(state.snapshot()))),turn=buildConversationContext(reopened.snapshot()).turns[0];
 expect(turn.changes?.[0]).toMatchObject({kind:'update',before:{start:date+' '+start,location:'腾讯会议',notes:'带合同'},after:{start:date+' 15:00',end:date+' 16:00'}});expect(turn.facts[0].start).toBe(date+' 15:00');
 const facts=projectDialogueFacts(discussion(reopened));expect(facts.events).toHaveLength(0);expect(facts.history[0].changes?.[0].before).toMatchObject({start:date+' '+start,historical:true,currentOccupancy:'unverified',authorityForWrites:false});expect(facts.history[0].facts?.[0].notes).toBe('带合同');
});
it('没有写前真实读取时不使用旧状态、创建结果或参数伪造before',async()=>{
 const f=calendarFixture();await f.observed.calendar.createEvent({title:'项目同步',date,startTime:'10:00'});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{startTime:'15:00',endTime:'16:00'}});
 expect(f.observed.writes().find(write=>write.kind==='update')?.beforeEvent).toBeUndefined();expect(f.observed.changes().some(change=>change.kind==='update')).toBe(false);
});
it('同一读取快照不能冒充连续两次修改前的状态',async()=>{
 const f=calendarFixture();await f.observed.calendar.listEvents({date});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{startTime:'15:00',endTime:'16:00'}});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{notes:'带原件'}});
 expect(f.observed.changes().filter(change=>change.kind==='update')).toHaveLength(1);expect(f.observed.writes()[1].beforeEvent).toBeUndefined();
});
it('后续读取发现目标消失时不复用同范围旧快照',async()=>{
 const f=calendarFixture();await f.observed.calendar.listEvents({date});f.clear();await f.observed.calendar.listEvents({date});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{startTime:'15:00',endTime:'16:00'}});
 expect(f.observed.writes()[0].beforeEvent).toBeUndefined();
});
it.each(['只带扫描件',''])('备注修改保留真实前后值及明确空串：%j',async notes=>{
 const f=calendarFixture();await f.observed.calendar.listEvents({date});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{notes}});const facts=projectDialogueFacts(discussion(record(f)));
 expect(facts.history[0].changes?.[0].before?.notes).toBe('带合同');expect(facts.history[0].changes?.[0].after?.notes).toBe(notes);expect(facts.history[0].facts?.[0].notes).toBe(notes);
});
it('供应商没有返回备注时历史不能推断为空',async()=>{
 const f=calendarFixture('10:00',null);await f.observed.calendar.listEvents({date});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{startTime:'15:00',endTime:'16:00'}});const facts=projectDialogueFacts(discussion(record(f)));
 expect(facts.history[0].changes?.[0].before).not.toHaveProperty('notes');expect(facts.history[0].facts?.[0]).not.toHaveProperty('notes');
});
it('持久化只留5条合法变更，不转发账户扩展或不同目标快照',()=>{
 const before={id:'a',title:'会面',start:date+' 10:00',notes:'原备注',token:'不应转发'},after={...before,start:date+' 15:00'};
 const raw=Array.from({length:8},()=>({kind:'update',before,after,authorization:'不应转发'}));const changes=conversationChangesOf(raw);expect(changes).toHaveLength(5);expect(JSON.stringify(changes)).not.toContain('token');expect(JSON.stringify(changes)).not.toContain('authorization');
 expect(conversationChangesOf([{kind:'update',before,after:{...after,id:'b'}},{kind:'update',before:{...before,start:'invalid'},after}])).toEqual([]);
});
it('纯讨论可引用前后历史直接回答，不申请当前日历，也不提供当前事件',async()=>{
 const f=calendarFixture();await f.observed.calendar.listEvents({date});await f.observed.calendar.updateEvent({eventId:'meeting:online',patch:{startTime:'15:00',endTime:'16:00'}});const data=discussion(record(f));let captured:any;
 const result=await composeDialogueReply(data,{model:'synthetic',transport:async request=>{captured=JSON.parse(request.messages[1].content);const change=captured.history[0].changes[0];return {content:JSON.stringify({scope:'scheduling',outcomeStates:captured.operations.map((operation:any)=>({operationId:operation.operationId,state:operation.state})),paragraphs:[{text:'原来是明天10点。刚才改的是腾讯会议那场，办公室那场不在这次修改里。',basis:'historical',refs:[change.before.ref,change.after.ref]}]})};}});
 expect(result.ok).toBe(true);expect(result.ok&&result.reply).toContain('原来是明天10点');expect(result).not.toHaveProperty('readRequest');expect(captured.events).toEqual([]);expect(f.reads).toBe(1);
});
it('回复拒绝模型自行编出的历史引用',async()=>{
 const f=calendarFixture();await f.observed.calendar.listEvents({date});const data=discussion(record(f));const result=await composeDialogueReply(data,{model:'synthetic',transport:async request=>{const facts=JSON.parse(request.messages[1].content);return {content:JSON.stringify({scope:'scheduling',outcomeStates:facts.operations.map((operation:any)=>({operationId:operation.operationId,state:operation.state})),paragraphs:[{text:'原来是9点。',refs:['history-change:99:1:before']}]})};}});expect(result.ok).toBe(false);
});

it.each([{partial:true},{complete:false}])('部分列表如实标记覆盖，不能提供修改前快照：%j',async coverage=>{
 const before={id:'partial:1',title:'项目会',start:date+' 10:00',end:date+' 11:00'};
 const observed=observeConversationCalendar({listEvents:async()=>({ok:true,data:[before],...coverage}),updateEvent:async()=>({ok:true,data:{...before,start:date+' 15:00',end:date+' 16:00'}})} as any);
 await observed.calendar.listEvents({date});expect(observed.queries()[0].complete).toBe(false);expect(observed.partial()).toBe(true);
 await observed.calendar.updateEvent({eventId:before.id,patch:{startTime:'15:00'}});expect(observed.writes()[0].beforeEvent).toBeUndefined();expect(observed.changes()).toEqual([]);
});
it('缺少before的修改和失败回执不产生已确认变更记录',async()=>{
 const observed=observeConversationCalendar({listEvents:async()=>({ok:true,data:[{id:'failed:1',title:'项目会',start:date+' 10:00'}]}),updateEvent:async()=>({ok:false,message:'unknown'})} as any);
 await observed.calendar.listEvents({date});await observed.calendar.updateEvent({eventId:'failed:1',patch:{startTime:'15:00'}});expect(observed.changes()).toEqual([]);
});
