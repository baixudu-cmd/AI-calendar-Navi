import {hasCompleteCalendarList} from '../calendar/read-completeness.js';
// 对话收尾：把实际业务结果交给回复层，限制补查次数，保存可追溯的操作状态。
import type {PendingClarificationState} from '../state/index.js';
import type {CalendarAction,EventQuery} from '../contract/index.js';
import type {SeedLiteItem} from '../seed-lite/index.js';
import type {ConversationQueryRecord} from '../state/conversation.js';
import type {CalendarAgentRequest,CalendarAgentResponse} from './types.js';
import type {observeConversationCalendar} from './conversation-calendar.js';
import {buildDialogueLayout,finishDialogueReply} from '../dialogue/reply-layout.js';
import {formatConfirmedPlan} from "./plan-reply.js";
import {renderDialogueFacts,type DialogueReplyInput} from '../dialogue/reply.js';
import {DIALOGUE_LIMITS} from '../dialogue/budget.js';
import {normalizeDialogueQuery} from '../dialogue/contracts.js';
export type TurnOperation={id:string;type:string;ok:boolean;calendarChanged:boolean;reply:string;warnings?:string[];clarification?:PendingClarificationState};
export type DialogueTrace={secretaryContext?:import("../secretary-memory/index.js").SecretaryContext;action?:CalendarAction;continuationId?:string;timeEvidence?:string;evidenceSourceText?:string;imageSourceText?:string;readPurpose?:ConversationQueryRecord['purpose'];operations?:TurnOperation[];todos?:SeedLiteItem[];todoCoverage?:'complete'|'unavailable'};
type Observation=ReturnType<typeof observeConversationCalendar>;
// 补查异常按读取失败处理，已经完成的操作仍沿用真实回执。
async function readForReply(observed:Observation,query:EventQuery){try{return await observed.calendar.listEvents(query);}catch{return {ok:false as const};}}
// 常规创建和查询直接用真实字段表达；跨来源总览与讨论才增加一次无工具推理。
export async function completeDialogueTurn(input:CalendarAgentRequest,result:CalendarAgentResponse,trace:DialogueTrace,observed:Observation):Promise<CalendarAgentResponse>{
 if(!input.decisionClient.replyToTurn||!trace.action||result.actionType==='scope_decline'||result.actionType==='rejected')return result;
 const operations=trace.operations||[{id:input.requestId||'current',type:result.actionType==='clarify'?'clarify':trace.action.type,ok:result.ok,calendarChanged:result.calendarChanged===true,reply:result.reply,...(result.postWriteWarning?{warnings:[result.postWriteWarning]}:{})}];
 const metadata=()=>({operations:operations.map(({id,type,ok,calendarChanged})=>({id,type,ok,calendarChanged})),queries:observed.queries()});
 if(!result.ok||operations.some(op=>!op.ok))return {...result,dialogue:metadata()};
 if(trace.action.type==='confirm_schedule'&&result.calendarChanged){const actual=observed.writes().filter(write=>write.ok&&write.kind==='create'&&write.event).map(write=>write.event!);if(actual.length)return {...result,reply:formatConfirmedPlan(actual,[],{now:input.now,timezone:input.timezone})+(result.postWriteWarning||''),dialogue:metadata()};}
 if(trace.action.type==='analyze_schedule')return {...result,dialogue:metadata()};
 if(trace.action.type==='conversation_reply'&&trace.action.kind==='acknowledge')return {...result,reply:'好。',dialogue:metadata()};
 let todos=trace.todos||input.state.snapshot().seed_items||[],todoCoverage=trace.todoCoverage||'unavailable';
 if(!trace.todos&&input.seedStore){try{todos=await input.seedStore.list();todoCoverage='complete';}catch{todoCoverage='unavailable';}}
 const build=():DialogueReplyInput=>{const queries=observed.queries(),answered=queries.filter(q=>q.purpose==='answer'&&q.ok),answerIds=new Set(answered.flatMap(q=>q.eventIds));const events=answered.length?observed.facts().filter(e=>answerIds.has(e.id)):[];return {request:trace.imageSourceText||input.text,now:input.now,timezone:input.timezone||'Asia/Shanghai',actionTypes:trace.action?.type==='compose_turn'?trace.action.actions.map(a=>a.type):[trace.action!.type],operations,events,writes:observed.writes(),queries,todos,state:input.state.snapshot(),fallbackReply:result.reply,todoCoverage,secretaryContext:trace.secretaryContext,factsPartial:observed.partial()};};
 const needsReasoning=trace.action.type==='review_agenda'||trace.action.type==='compose_turn'&&trace.action.actions.some(action=>action.type==='review_agenda')||trace.action.type==='conversation_reply'&&trace.action.kind==='discuss';
 if(!needsReasoning){const facts=build();return {...result,reply:trace.action.type==='compose_turn'?finishDialogueReply(facts,buildDialogueLayout(facts),[]):renderDialogueFacts(facts),dialogue:metadata()};}
 // 讨论沿用当前明确的日期范围重新读取；历史本身不能证明今天仍然空闲。
 if(trace.action.type==='conversation_reply'){
   const discussion=input.state.snapshot().conversation_context?.discussion;
   const previousQuery=[...(input.state.snapshot().conversation_context?.turns||[])].reverse().flatMap(turn=>[...(turn.queries||[])].reverse()).find(query=>query.ok&&query.complete)?.query;
   const query=trace.action.query||(discussion?.range?{range:discussion.range}:previousQuery);
   if(query){trace.readPurpose='answer';const read=await readForReply(observed,query);if(!hasCompleteCalendarList(read)){const preserved=operations.filter(operation=>operation.type!=='conversation_reply').map(operation=>operation.reply);const warnings=operations.flatMap(operation=>operation.warnings||[]);return {...result,ok:false,reply:[...preserved,'这次未能完整读到日历，暂时不能判断那段时间的安排。',...warnings].filter(Boolean).join('\n'),dialogue:metadata()};}}
 }
 let reply=renderDialogueFacts(build()),extraReads=trace.action.type==='conversation_reply'&&observed.queries().some(q=>q.purpose==='answer')?1:0;
 for(let attempt=0;attempt<DIALOGUE_LIMITS.maxReplyModelCalls;attempt++){
  let answer;try{answer=await input.decisionClient.replyToTurn(build());}catch{return {...result,reply,dialogue:metadata()};}
  if(!answer.ok)return {...result,reply,dialogue:metadata()};
  if(answer.readRequest){
   const query=normalizeDialogueQuery(answer.readRequest);if(!query||extraReads>=DIALOGUE_LIMITS.maxExtraReads||attempt+1>=DIALOGUE_LIMITS.maxReplyModelCalls)return {...result,reply,dialogue:metadata()};
   extraReads++;trace.readPurpose='answer';const read=await readForReply(observed,query);
   if(!hasCompleteCalendarList(read))return {...result,reply:reply+'\n这次未能完整读到补查的日历，暂时不能判断那段时间的安排。',dialogue:metadata()};
   reply=renderDialogueFacts(build());
   continue;
  }
  reply=answer.reply;break;
 }
 for(const warning of operations.flatMap(op=>op.warnings||[]))if(!reply.includes(warning))reply+=warning;
 return {...result,reply,dialogue:metadata()};
}
