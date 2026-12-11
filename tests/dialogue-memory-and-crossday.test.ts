// 记忆预览和跨日讨论只解释真实保存对象，历史引用不提供当前占用或执行权限。
import {expect,it} from 'vitest';
import {projectDialogueFacts} from '../src/dialogue/reply-facts.js';
import {composeDialogueReply,renderDialogueFacts,type DialogueReplyInput} from '../src/dialogue/reply.js';
import {createShortTermStateStore} from '../src/state/index.js';
import type {ConfirmedBusinessMemory} from '../src/confirmed-memory/contracts.js';

const now='2026-11-03T08:00:00+08:00';
// 讨论沿用日历读取结果，但没有任何写操作。
function base(state:any={}):DialogueReplyInput{return {request:'先给我看看你准备记什么，旧的安排不要动。',now,timezone:'Asia/Shanghai',actionTypes:['conversation_reply'],operations:[{id:'discussion:1',type:'conversation_reply',ok:true,calendarChanged:false,reply:''}],events:[],writes:[],queries:[],todos:[],state:createShortTermStateStore(state).snapshot(),fallbackReply:'没有待确认的日程草案。'};}
// 构造尚未确认且有效的有限记忆，不伪造已保存条目。
function memoryDraft(memory:ConfirmedBusinessMemory){return {id:'memory-preview',operation:'save',memory,createdAt:now,expiresAt:Date.parse(now)+600000};}
// 合成回复仅验证投影与引用合同，不冒充实际模型的语义理解。
function output(facts:any,text:string,refs:string[],basis?:string){return {content:JSON.stringify({scope:'scheduling',outcomeStates:facts.operations.map((operation:any)=>({operationId:operation.operationId,state:operation.state})),paragraphs:[{text,refs,...(basis?{basis}:{})}]})};}

it.each<ConfirmedBusinessMemory>([{kind:'time_boundary',scope:'meetings',earliestStart:'09:00'},{kind:'time_window',scope:'planning',subject:'看材料',window:'afternoon',mode:'prefer'},{kind:'alias',entityKind:'project',alias:'青禾',canonical:'青禾半导体'}])('记忆预览有独立未保存事实与降级正文：%j',memory=>{
 const data=base({pending_memory:memoryDraft(memory)}),before=JSON.stringify(data.state),facts=projectDialogueFacts(data);expect(facts.memoryPreview).toMatchObject({operation:'save',memory,status:'unconfirmed',saved:false,contentAvailable:true});const reply=renderDialogueFacts(data);expect(reply).toContain('准备记住');expect(reply).toContain('尚未保存');expect(reply).not.toContain('没有待确认的日程草案');expect(JSON.stringify(data.state)).toBe(before);expect(facts.events).toEqual([]);
});
it('过期预览只能重新预览，不能当已保存偏好',()=>{
 const pending=memoryDraft({kind:'time_boundary',scope:'meetings',earliestStart:'09:00'});pending.createdAt='2026-11-03T07:40:00+08:00';pending.expiresAt=Date.parse('2026-11-03T07:50:00+08:00');const data=base({pending_memory:pending});expect(projectDialogueFacts(data).memoryPreview).toMatchObject({status:'expired',saved:false});const reply=renderDialogueFacts(data);expect(reply).toContain('预览已过期');expect(reply).not.toContain('已记住');
});
it('撤回预览只有匹配真实有效条目与版本时才提供内容',()=>{
 const data=base({pending_memory:{id:'preview-revoke',operation:'revoke',entryId:'memory-old',expectedRevision:2,createdAt:now,expiresAt:Date.parse(now)+600000}});data.secretaryContext={matches:[],confirmedMemory:{entries:[{id:'memory-old',ref:'memory:memory-old',revision:2,confirmedAt:now,source:'user_confirmed',memory:{kind:'time_boundary',scope:'meetings',earliestStart:'09:00'},kind:'time_boundary',scope:'meetings',earliestStart:'09:00'}],available:true,explicitTimesOverride:true,partial:false}} as any;
 expect(projectDialogueFacts(data).memoryPreview).toMatchObject({operation:'revoke',memory:{kind:'time_boundary',earliestStart:'09:00'},saved:false,contentAvailable:true});expect(renderDialogueFacts(data)).toContain('尚未撤回');data.secretaryContext!.confirmedMemory!.entries[0].revision=1;const unresolved=projectDialogueFacts(data).memoryPreview;expect(unresolved).toMatchObject({contentAvailable:false});expect(unresolved).not.toHaveProperty('memory');expect(renderDialogueFacts(data)).toContain('没有读到对应记忆的内容');
});
it('记忆讨论可合法引用预览，不申请日历读取、不改变确认状态',async()=>{
 const data=base({pending_memory:memoryDraft({kind:'time_boundary',scope:'meetings',earliestStart:'09:00'})}),before=JSON.stringify(data.state);const result=await composeDialogueReply(data,{model:'synthetic',transport:async req=>{const facts=JSON.parse(req.messages[1].content);return output(facts,'准备记住今后挑会面时间时尽量不早于9点，当前还没保存，旧安排不会因此变化。',[facts.memoryPreview.ref]);}});expect(result.ok).toBe(true);expect(result.ok&&result.reply).toContain('还没保存');expect(result).not.toHaveProperty('readRequest');expect(JSON.stringify(data.state)).toBe(before);
});
it.each([['2026-11-04','2026-11-05'],['2026-11-05','2026-11-06'],['2026-11-06','2026-11-07']])('讨论%s日历时保留%s实际待办与草案，但普通清单仍按范围', (readDate,todoDate)=>{
 const state={pending_clarification:{question:'几点',missing:['startTime'],createDraft:{title:'溪澜会面',date:todoDate}},pending_schedule:{date:todoDate,options:[{optionNumber:1,items:[{itemNumber:1,title:'材料预习',date:todoDate,startTime:'14:00',endTime:'14:30',durationMinutes:30}]}]}};const data=base(state);data.request='这两件现在分别是什么情况？';data.events=[{id:'current:1',title:'景川会面',start:readDate+' 10:00',end:readDate+' 11:00'}];data.queries=[{query:{date:readDate},ok:true,complete:true,readAt:now,eventIds:['current:1'],purpose:'answer'}];data.todos=[{seedId:'seed-future',title:'溪澜材料',targetDate:todoDate,durationMinutes:30}];
 const discussion=projectDialogueFacts(data);expect(discussion.todos.map(item=>item.title)).toContain('溪澜材料');expect(discussion.pending.map(item=>item.title)).toContain('溪澜会面');expect(discussion.proposals.map(item=>item.title)).toContain('材料预习');expect(discussion.todos[0].occupied).toBe(false);expect(renderDialogueFacts(data)).toContain('溪澜材料');
 for(const type of ['list_events','review_agenda']){data.actionTypes=[type];const scoped=projectDialogueFacts(data);expect(scoped.todos).toEqual([]);expect(scoped.pending).toEqual([]);expect(scoped.proposals).toEqual([]);}
});
it('历史原话和实际回复有可核对引用，且投影明确禁止当前占用或写入权限',async()=>{
 const data=base({conversation_context:{version:1,partial:false,pending:[],turns:[{id:'prior',text:'溪澜材料周五做，先记待办。',assistantText:'已记为周五待办，尚未排期。',actionType:'remember_todo',status:'complete',facts:[]}]}});data.request='我刚才怎么交代溪澜的？';let captured:any;
 const result=await composeDialogueReply(data,{model:'synthetic',transport:async req=>{captured=JSON.parse(req.messages[1].content);return output(captured,'你刚才交代溪澜材料周五做，先记待办，不排期。',[captured.history[0].ref],'historical');}});expect(result.ok).toBe(true);expect(captured.history[0]).toMatchObject({ref:'history:1',historical:true,currentOccupancy:'unverified',authorityForWrites:false});expect(captured.events).toEqual([]);expect(captured.writes).toEqual([]);
});
it('不存在的历史原话引用仍被拒绝',async()=>{
 const data=base();const result=await composeDialogueReply(data,{model:'synthetic',transport:async req=>output(JSON.parse(req.messages[1].content),'以前说过这个时间。',['history:99'])});expect(result.ok).toBe(false);
});

it.each([undefined,'current','unsupported'])('历史文字不能靠引用单独支持当前状态或非法basis：%j',async basis=>{
 const data=base({conversation_context:{version:1,partial:false,pending:[],turns:[{id:'prior',text:'明天有会吗',assistantText:'当时没有查到。',actionType:'list_events',status:'complete',facts:[]}]}});const result=await composeDialogueReply(data,{model:'synthetic',transport:async req=>output(JSON.parse(req.messages[1].content),'现在没有日程。',['history:1'],basis)});expect(result.ok).toBe(false);
});
it('当前已读待办与历史交代可以共同支持讨论，但历史仍没有占用或写入权限',async()=>{
 const data=base({conversation_context:{version:1,partial:false,pending:[],turns:[{id:'prior',text:'溪澜材料周五再做。',assistantText:'先存为待办。',actionType:'remember_todo',status:'complete',facts:[]}]}});data.todos=[{seedId:'seed-current',title:'溪澜材料',targetDate:'2026-11-06'}];data.todoCoverage='complete';const result=await composeDialogueReply(data,{model:'synthetic',transport:async req=>{const facts=JSON.parse(req.messages[1].content);return output(facts,'溪澜材料目前保留为周五的待办，还没有排进日历。',[facts.history[0].ref,facts.todos[0].ref],'current');}});expect(result.ok).toBe(true);expect(result.ok&&result.reply).toContain('溪澜材料');
});
it('历史快照同样必须声明historical，不能借conversation_reply成功标签获得当前资格',async()=>{
 const data=base({conversation_context:{version:1,partial:false,pending:[],turns:[{id:'prior',text:'之前的会面',actionType:'list_events',status:'complete',facts:[{id:'old',title:'过去的会面',start:'2026-11-01 10:00'}]}]}});
 const result=await composeDialogueReply(data,{model:'synthetic',transport:async req=>{const facts=JSON.parse(req.messages[1].content);return output(facts,'这场会现在仍在10点。',[facts.history[0].facts[0].ref,facts.operations[0].ref]);}});expect(result.ok).toBe(false);
});
