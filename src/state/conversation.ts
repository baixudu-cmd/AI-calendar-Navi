import {prepareSeedPeriodContext} from './seed-period-context.js';
import {preparePeriodContext} from './period-context.js';
// 微信业务对话保留原文、实际展示和结构化结果；历史数据不授予任何执行权限。
import {resolveContextEvent} from "./business-resolution.js";
import {resolveClarifyDraft,creationFields,validClarifyDuration,validUnqualifiedStartTime,validClarifyWindow,draftPeriodEvidence,type ClarifyEventDraft} from '../contract/clarify-draft.js';
import {bindConfirmationCall} from './confirmation-context.js';
import {getPreparedToolMetadata,setPreparedToolMetadata} from './prepared-tool.js';
import {BUSINESS_MISSING_FIELDS} from '../business-scope/index.js';
import type {ScheduleAnalysis} from "../decision/model/schedule-analysis.js";
import type {CalendarAction, EventDraft} from '../contract/index.js';
import type {ShortTermState, ShortTermStateStore, PendingClarificationState} from './index.js';
import type {CalendarAgentResponse} from '../agent-api/types.js';
import type {FeishuCalendarEvent} from '../calendar/feishu/types.js';
import {calendarEventInterval} from '../calendar/time-interval.js';
import {hasStartTimeEvidence} from '../tool-contract/time-evidence.js';
import {CONVERSATION_LIMITS,queriesOf,operationsOf,discussionOf,discussionRecord,expiredOf,instant,publicId,type ConversationQueryRecord,type ConversationOperationRecord,type ConversationDiscussion,type ExpiredConfirmation} from './conversation-records.js';
export type {ConversationQueryRecord,ConversationOperationRecord} from './conversation-records.js';

export type ConversationFact={id:string;title:string;start:string;end?:string;location?:string;notes?:string;busy?:boolean;durationMinutes?:number};
export type ConversationChange={kind:'create'|'update'|'delete';before?:ConversationFact;after?:ConversationFact};
export type ConversationPending={status?:'uncertain';confirmationExpired?:boolean;id:string;question:string;responseMode?:import('../contract/clarification-mode.js').ClarificationMode;missing:string[];draft:ClarifyEventDraft;sourceText:string;timeEvidence?:string};
export type ConversationTurn={id:string;text:string;actionType:string;status:'complete'|'failed'|'changed';time?:string;assistantText?:string;queries?:ConversationQueryRecord[];operations?:ConversationOperationRecord[];activeEventIds?:string[];analysis?:ScheduleAnalysis;changes?:ConversationChange[];facts:ConversationFact[]};
export type ConversationState={version:1;turns:ConversationTurn[];pending:ConversationPending[];partial:boolean;discussion?:ConversationDiscussion;confirmationExpiredAt?:string;expiredConfirmations?:ExpiredConfirmation[]};
const {turns:MAX_TURNS,pending:MAX_PENDING,contextBytes:MAX_CONTEXT_BYTES,storageBytes:MAX_STORAGE_BYTES}=CONVERSATION_LIMITS;
const draftKeys=['title','date','startTime','endTime','endDate','location','notes','reminderMinutes','reminderAtStart'] as const;
// 所有外来对象先过字段白名单，旧状态中的扩展字段不能进入模型。
function draftOf(value:unknown):ClarifyEventDraft{
  if(!record(value))return {};
  const draft:Record<string,unknown>={};
  for(const key of draftKeys){const field=value[key];if(typeof field==='string'&&field.length<=2000)draft[key]=field;}
  if(typeof value.reminderAtStart==='boolean')draft.reminderAtStart=value.reminderAtStart;
  if(typeof value.reminderMinutes==='number'&&Number.isSafeInteger(value.reminderMinutes)&&value.reminderMinutes>=0)draft.reminderMinutes=value.reminderMinutes;
  if(Array.isArray(value.reminderMinutes)&&value.reminderMinutes.length<=3&&value.reminderMinutes.every(n=>Number.isSafeInteger(n)&&n>=0))draft.reminderMinutes=[...value.reminderMinutes];
  if(validClarifyDuration(value.durationMinutes))draft.durationMinutes=value.durationMinutes;
  if(validClarifyWindow(value.preferredWindow))draft.preferredWindow=value.preferredWindow;
  if(validUnqualifiedStartTime(value.unqualifiedStartTime)&&value.startTime===undefined&&str(value.startTimeEvidence,300)){draft.unqualifiedStartTime=value.unqualifiedStartTime;draft.startTimeEvidence=value.startTimeEvidence;}else if(str(value.startTimeEvidence,300))draft.startTimeEvidence=value.startTimeEvidence;
  return draft;
}
// 日历只采集提供商明确返回的字段；缺少结束时间时不猜时长。
function factOf(value:unknown):ConversationFact|null{
  if(!record(value)||!str(value.id,500)||!str(value.title,1000)||!str(value.start,100))return null;
  const result:ConversationFact={id:value.id,title:value.title,start:value.start};
  if(str(value.end,100))result.end=value.end;
  if(str(value.location,2000)||value.location==='')result.location=value.location;
  if(typeof value.notes==='string'&&value.notes.length<=2000)result.notes=value.notes;
  if(!calendarEventInterval({start:result.start}))return null;
  if(value.end!==undefined&&!calendarEventInterval({start:result.start,end:result.end}))return null;
  if(typeof value.busy==='boolean')result.busy=value.busy;
  const interval=result.end?calendarEventInterval(result):null;
  if(interval)result.durationMinutes=interval.endMinute-interval.startMinute;
  return result;
}
// 变更历史只保留可核对的业务快照，失败和缺少写前读取的修改不伪造旧值。
export function conversationChangesOf(value:unknown):ConversationChange[]{
 if(!Array.isArray(value))return [];
 const output:ConversationChange[]=[];
 for(const raw of value){
  if(!record(raw)||!['create','update','delete'].includes(raw.kind))continue;
  const before=factOf(raw.before),after=factOf(raw.after);
  if(raw.kind==='create'&&after)output.push({kind:'create',after});
  else if(raw.kind==='delete'&&before)output.push({kind:'delete',before});
  else if(raw.kind==='update'&&before&&after&&before.id===after.id)output.push({kind:'update',before,after});
  if(output.length===5)break;
 }
 return output;
}
// 状态恢复同样执行白名单和容量限制，不能信任磁盘中的任意扩展。
export function normalizeConversation(value:unknown):ConversationState|undefined{
  if(!record(value)||value.version!==1||!Array.isArray(value.turns)||!Array.isArray(value.pending))return undefined;
  const turns:ConversationTurn[]=[],pending:ConversationPending[]=[];
  for(const item of value.turns){if(!record(item)||!str(item.id,200)||!str(item.text,2000)||!str(item.actionType,100)||!['complete','failed','changed'].includes(String(item.status)))continue;turns.push({id:item.id,text:item.text,actionType:item.actionType,status:item.status as ConversationTurn['status'],...(str(item.time,100)?{time:item.time}:{}),...turnDetails(item),...(analysisOf(item.analysis)?{analysis:analysisOf(item.analysis)}:{}),facts:Array.isArray(item.facts)?item.facts.map(factOf).filter((f):f is ConversationFact=>!!f).slice(0,50):[]});}
  for(const item of value.pending){if(!record(item)||!str(item.id,210)||!str(item.question,2000)||!str(item.sourceText,2000)||!Array.isArray(item.missing)||!item.missing.every(m=>typeof m==='string'&&([...BUSINESS_MISSING_FIELDS,'duration','preference'] as readonly string[]).includes(m)))continue;if(record(item.draft)&&item.draft.durationMinutes!==undefined&&!validClarifyDuration(item.draft.durationMinutes))continue;const draft=draftOf(item.draft);if(draft.unqualifiedStartTime&&(!item.missing.includes('timePeriod')||!hasStartTimeEvidence({startTime:draft.unqualifiedStartTime,startTimeEvidence:draft.startTimeEvidence},item.sourceText,{allowAmbiguousPeriod:true}))){delete draft.unqualifiedStartTime;delete draft.startTimeEvidence;}pending.push({...(item.status==='uncertain'?{status:'uncertain' as const}:{}),...(item.confirmationExpired===true?{confirmationExpired:true}:{}),id:item.id,question:item.question,...(["ask","hold","review"].includes(String(item.responseMode))?{responseMode:item.responseMode as ConversationPending["responseMode"]}:{}),missing:[...item.missing],draft,sourceText:item.sourceText,...(str(item.timeEvidence,300)&&hasStartTimeEvidence({...draft,startTimeEvidence:item.timeEvidence},item.sourceText)?{timeEvidence:item.timeEvidence}:{})});}
  const result:ConversationState={version:1,turns:turns.slice(-MAX_TURNS),pending:pending.slice(-MAX_PENDING),partial:value.partial===true||pending.length!==value.pending.length||turns.length>MAX_TURNS||pending.length>MAX_PENDING||value.turns.some((t:any)=>record(t)&&(detailsPartial(t)||Array.isArray(t.facts)&&t.facts.length>50))};
  const discussion=discussionOf(turns,discussionRecord(value.discussion));if(discussion)result.discussion=discussion;
  if(instant(value.confirmationExpiredAt))result.confirmationExpiredAt=value.confirmationExpiredAt;
  const expired=expiredOf(value.expiredConfirmations);if(expired.length)result.expiredConfirmations=expired;
  if(Array.isArray(value.expiredConfirmations)&&expired.length!==value.expiredConfirmations.length)result.partial=true;
  while(bytes(result)>MAX_STORAGE_BYTES&&result.turns.length){result.turns.shift();result.partial=true;}
  while(bytes(result)>MAX_STORAGE_BYTES&&result.pending.length){result.pending.shift();result.partial=true;}
  while(bytes(result)>MAX_STORAGE_BYTES&&result.expiredConfirmations?.length){result.expiredConfirmations.shift();result.partial=true;}
  if(bytes(result)>MAX_STORAGE_BYTES){delete result.discussion;result.partial=true;}
  return result;
}
// 提供完整对象并控制模型预算；未解决事项优先，无法容纳时明确说明缺失。
export function buildConversationContext(state:ShortTermState):ConversationState{
  const source=normalizeConversation(state.conversation_context)||{version:1 as const,turns:[],pending:[],partial:false};
  const result:ConversationState={version:1,turns:[],pending:[],partial:source.partial};
  if(source.confirmationExpiredAt)result.confirmationExpiredAt=source.confirmationExpiredAt;
  const discussion=source.discussion;
  if(discussion){if(bytes({...result,discussion})<=MAX_CONTEXT_BYTES)result.discussion=discussion;else result.partial=true;}
  for(const pending of [...source.pending].reverse())if(bytes({...result,pending:[pending,...result.pending]})<=MAX_CONTEXT_BYTES)result.pending.unshift(pending);else result.partial=true;
  for(const turn of [...source.turns].reverse())if(bytes({...result,turns:[turn,...result.turns]})<=MAX_CONTEXT_BYTES)result.turns.unshift(turn);else result.partial=true;
  for(const item of [...(source.expiredConfirmations||[])].reverse())if(bytes({...result,expiredConfirmations:[item,...(result.expiredConfirmations||[])]})<=MAX_CONTEXT_BYTES)result.expiredConfirmations=[item,...(result.expiredConfirmations||[])];else result.partial=true;
  return result;
}
// 工具执行完成后记录结果；范围拒绝不读写业务历史，未知写入不能关闭待补事项。
export function recordConversationTurn(input:{state:ShortTermStateStore;id:string;text:string;now?:string;action?:CalendarAction;result:CalendarAgentResponse;facts?:FeishuCalendarEvent[];changes?:ConversationChange[];factsPartial?:boolean;continuationId?:string;timeEvidence?:string;evidenceSourceText?:string;queries?:ConversationQueryRecord[];operations?:(ConversationOperationRecord & {clarification?:PendingClarificationState})[]}):void{
  if(!input.action||input.action.type==='scope_decline'||['rejected','scope_decline'].includes(input.result.actionType))return;
  const current=normalizeConversation(input.state.snapshot().conversation_context)||{version:1 as const,turns:[],pending:[],partial:false};
  if(current.turns.some(t=>t.id===input.id))return;
  const changed=input.result.calendarChanged===true;
  const operations=input.operations??[{id:input.id,type:input.result.actionType,ok:input.result.ok,calendarChanged:changed}];
  const turn:ConversationTurn={id:input.id,text:input.text.slice(0,2000),actionType:input.result.actionType,status:input.result.ok?'complete':changed?'changed':'failed',...(input.now?{time:input.now}:{}),...turnDetails({assistantText:input.result.reply,queries:input.queries,operations,changes:input.changes,activeEventIds:activeIds(input)}),...(analysisOf(input.result.analysis)?{analysis:analysisOf(input.result.analysis)}:{}),facts:(input.facts||[]).map(factOf).filter((f):f is ConversationFact=>!!f).slice(-50)};
  let pending=current.pending;
  const clarification=input.state.snapshot().pending_clarification;
  if(input.result.ok&&input.action.type==='dismiss_context')pending=[];
  else if(input.result.ok&&input.result.calendarChanged&&input.continuationId)pending=pending.filter(p=>p.id!==input.continuationId);
  else if(!input.result.ok&&input.result.calendarChanged&&input.continuationId)pending=pending.map(p=>p.id===input.continuationId?{...p,status:'uncertain' as const}:p);
  if(input.result.actionType==='create_conflict'&&input.continuationId){const conflict=input.state.snapshot().pending_conflict;if(conflict)input.state.update({pending_conflict:{...conflict,continuationId:input.continuationId}});}
  if(input.action.type==='compose_turn') {
    for(const [index,step] of input.action.actions.entries()) {
      pending=composedPending(pending,step,input.operations?.[index],{id:input.id,text:input.text,index});
    }
  } else if(input.result.ok&&['clarify','create_and_clarify'].includes(input.action.type)&&!(input.action.type==='clarify'&&input.action.resolution)&&clarification) {
    pending=registerPending(pending,clarification,{id:`ctx:${input.id}`,text:input.text,continuationId:input.continuationId,timeEvidence:input.timeEvidence,sourceText:input.evidenceSourceText});
  }
  const next=normalizeConversation({...current,version:1,turns:[...current.turns,turn],pending,partial:current.partial||input.factsPartial===true||(input.facts?.length||0)>50||detailsPartial({assistantText:input.result.reply,queries:input.queries,operations:input.operations,changes:input.changes})});
  if(next)input.state.update({conversation_context:next});
}
// 每步落盘前只登记待补对象，不新增历史；外层收尾使用相同编号合并。
export function recordComposedClarification(input:{state:ShortTermStateStore;id:string;text:string;index:number;step:CalendarAction;operation:ConversationOperationRecord & {clarification?:PendingClarificationState}}):void{
  const current=normalizeConversation(input.state.snapshot().conversation_context)||{version:1 as const,turns:[],pending:[],partial:false};
  const pending=composedPending(current.pending,input.step,input.operation,input);
  if(pending===current.pending)return;
  const next=normalizeConversation({...current,pending});
  if(next)input.state.update({conversation_context:next});
}
// 同一个步骤在执行保存和最终收尾中共用编号，实际转创建或待办的步骤不登记。
function composedPending(pending:ConversationPending[],step:CalendarAction,operation:(ConversationOperationRecord & {clarification?:PendingClarificationState})|undefined,context:{id:string;text:string;index:number}):ConversationPending[]{
  if(step.type!=='clarify'||step.resolution||!operation?.ok||operation.type!=='clarify'||operation.calendarChanged||!operation.clarification)return pending;
  const meta=getPreparedToolMetadata(step);
  return registerPending(pending,operation.clarification,{id:`ctx:${context.id}:${context.index+1}`,text:context.text,continuationId:meta?.continuationId,timeEvidence:meta?.timeEvidence,sourceText:meta?.sourceText});
}
// 每条追问使用其实际草案和独立编号，续接时保留原对象与该对象的时间证据。
function registerPending(pending:ConversationPending[],clarification:PendingClarificationState,context:{id:string;text:string;continuationId?:string;timeEvidence?:string;sourceText?:string}):ConversationPending[]{
  const previous=context.continuationId?pending.find(item=>item.id===context.continuationId):undefined;
  const id=previous?.id||context.id,draft=draftOf(clarification.createDraft);
  const suppliedText=context.sourceText||context.text;
  const evidence=context.timeEvidence&&hasStartTimeEvidence({...draft,startTimeEvidence:context.timeEvidence},suppliedText)?context.timeEvidence:previous?.timeEvidence;
  const sourceText=evidence===previous?.timeEvidence?previous?.sourceText||suppliedText:suppliedText;
  const item:ConversationPending={id,question:clarification.question,...(clarification.responseMode?{responseMode:clarification.responseMode}:{}),missing:[...clarification.missing],draft,sourceText,...(evidence?{timeEvidence:evidence}:{})};
  return [...pending.filter(previous=>previous.id!==id),item];
}
// 续接只允许引用当前未解决编号；继承旧字段时不会借用其他事项的原文。
export function prepareConversationToolCall(value:unknown,request:{text:string;state:ShortTermState;now?:string}):{value:any;sourceText:string;continuationId?:string;timeEvidence?:string}{
  if(!record(value)||!record(value.arguments))return {value,sourceText:request.text};
  value=bindConfirmationCall(value,request.state);
  if(record(value)&&value.toolName==='calendar.update_event'&&value.arguments?.target?.kind==='context_event'&&!resolveContextEvent(request.state,value.arguments.target.ref,request.now))throw Error('日程选择已失效，请重新核对。');
  if(!record(value)||!record(value.arguments))throw Error("对话工具参数无效");
  if(value.toolName==='calendar.plan_range'&&value.arguments.contextRef==='pending_plan'){const plan=request.state.pending_plan;if(!plan||plan.status!=='draft')throw Error('没有可继续修改的待确认方案。');return {value:{...value,arguments:{...value.arguments,startDate:value.arguments.startDate??plan.startDate,endDate:value.arguments.endDate??plan.endDate}},sourceText:request.text};}
  if(value.toolName==='assistant.compose_turn'){
    if(!Array.isArray(value.arguments.steps)||value.arguments.steps.length>4)throw Error('组合要求超过范围');
    const steps=value.arguments.steps.map((step:any)=>{if(step?.toolName==='assistant.compose_turn')throw Error('不能嵌套组合要求');const prepared=prepareConversationToolCall(step,request);if(record(prepared.value))setPreparedToolMetadata(prepared.value,prepared);return prepared.value;});
    return {value:{...value,arguments:{...value.arguments,steps}},sourceText:request.text};
  }
  const args={...value.arguments},id=args.continuationId;
  if(args.periodContextId!==undefined){
   if(id!==undefined||!["calendar.create_event","calendar.create_reminder"].includes(String(value.toolName)))throw Error("时段引用只能用于独立创建，不能与同事项续接混用。");
   const prepared=preparePeriodContext(args,request);return {value:{...value,arguments:prepared.arguments},sourceText:prepared.sourceText,timeEvidence:prepared.timeEvidence};
  }
  if(id===undefined){
    if(['calendar.create_event','calendar.create_reminder'].includes(String(value.toolName))){const seedPeriod=prepareSeedPeriodContext(args,request);if(seedPeriod)return {value:{...value,arguments:seedPeriod.arguments},sourceText:seedPeriod.sourceText,timeEvidence:seedPeriod.timeEvidence};}
    if(value.toolName==='assistant.clarify'&&record(args.createDraft))args.createDraft=resolveClarifyDraft({},args.createDraft);
    const preparedValue:Record<string,any>={...value,arguments:args};
    if(preparedValue.toolName==='assistant.clarify'&&record(args.createDraft)&&args.createDraft.startTime!==undefined){
      const evidence=args.createDraft.startTimeEvidence||request.text;
      if(!hasStartTimeEvidence({...args.createDraft,startTimeEvidence:evidence},request.text))throw Error('草案开始时间缺少本条原文证据，请追问具体时间。');
      return {value:preparedValue,sourceText:request.text,timeEvidence:evidence.length<=300?evidence:undefined};
    }
    return {value:preparedValue,sourceText:request.text,timeEvidence:readEvidence(preparedValue,request.text)};
  }
  if(typeof id!=='string'||!['calendar.create_event','calendar.create_reminder','assistant.clarify'].includes(String(value.toolName)))throw Error('续接编号只能用于补全当前事项。');
  const pending=buildConversationContext(request.state).pending.find(p=>p.id===id);
  if(!pending)throw Error('该待补事项已结束或无法找到，请核对当前事项。');
  if(pending.confirmationExpired&&(value.toolName!=='assistant.clarify'||!Array.isArray(args.missing)||!args.missing.includes('confirmed')))throw Error('旧确认已过期，请重新核对草案并等待确认。');
  if(pending.status==='uncertain')throw Error('该事项已有写入但结果待核对，请先查询日历，不得重复创建。');
  delete args.continuationId;
  const isClarify=value.toolName==='assistant.clarify';
  if(isClarify&&args.responseMode===undefined&&pending.responseMode==='hold')args.responseMode='hold';
  const supplied=isClarify?(record(args.createDraft)?args.createDraft:{}):args;
  const merged=resolveClarifyDraft(pending.draft,supplied);
  // 时段补充只合并当前被选中的待补原文，不借用其他事项的历史时刻。
  let sourceText=request.text;
  if(!pending.missing.includes('timePeriod')&&!pending.draft.unqualifiedStartTime&&validClarifyWindow(pending.draft.preferredWindow)&&supplied.startTime!==undefined&&!(typeof supplied.startTimeEvidence==='string'&&/凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚/.test(supplied.startTimeEvidence)&&hasStartTimeEvidence({...merged,startTimeEvidence:supplied.startTimeEvidence},request.text))){
   const evidence=draftPeriodEvidence(pending.draft.preferredWindow,{...merged,startTimeEvidence:supplied.startTimeEvidence},request.text);merged.startTimeEvidence=evidence;sourceText=evidence+'；\n'+request.text;
  }
  if(pending.missing.includes('timePeriod')&&merged.startTime!==undefined){
    const hint=pending.draft.unqualifiedStartTime;
    const hasHint=validUnqualifiedStartTime(hint)&&hasStartTimeEvidence({startTime:hint,startTimeEvidence:pending.draft.startTimeEvidence},pending.sourceText,{allowAmbiguousPeriod:true});
    const proposed=typeof merged.startTime==='string'?merged.startTime.split(':').map(Number):[];
    const sameClock=hasHint&&proposed.length>=2&&proposed[0]%12===Number(hint!.slice(0,2))%12&&proposed[1]===Number(hint!.slice(3,5));
    if(!hasStartTimeEvidence({...merged,startTimeEvidence:merged.startTimeEvidence||request.text},request.text)){
      if(!sameClock)throw Error('请明确本事项的完整开始时刻，不能借另一事项的钟点补时段。');
      // 旧钟点与本轮时段分别来自实际原文，不要求模型虚构连续的下午三点片段。
      const currentEvidence=typeof supplied.startTimeEvidence==='string'&&request.text.includes(supplied.startTimeEvidence)?supplied.startTimeEvidence:request.text;
      const joinedEvidence=pending.draft.startTimeEvidence+'\n'+currentEvidence;
      if(joinedEvidence.length>2000||!hasStartTimeEvidence({...merged,startTimeEvidence:joinedEvidence},joinedEvidence))throw Error('请明确这个钟点属于上午、下午还是夜里。');
      merged.startTimeEvidence=joinedEvidence;sourceText=joinedEvidence;
    }
  }
  if(merged.startTime===pending.draft.startTime&&pending.timeEvidence&&hasStartTimeEvidence({...pending.draft,startTimeEvidence:pending.timeEvidence},pending.sourceText)){
    merged.startTimeEvidence=pending.timeEvidence;sourceText=pending.sourceText+'\n'+request.text;
  }
  if(isClarify&&merged.startTime!==undefined&&!hasStartTimeEvidence({...merged,startTimeEvidence:merged.startTimeEvidence||request.text},sourceText))throw Error('待补事项的开始时间尚未由用户说明。');
  const prepared={...value,arguments:isClarify?{...args,createDraft:merged}:creationFields(merged)};
  return {value:prepared,sourceText,continuationId:id,timeEvidence:readEvidence(prepared,sourceText)||pending.timeEvidence};
}
// 只保存已通过本条用户原文检查的时间片段，不把完整历史当作通用证据。
function readEvidence(value:any,text:string):string|undefined{const draft=value.toolName==='assistant.clarify'?value.arguments?.createDraft:value.arguments;if(record(draft)&&str(draft.startTimeEvidence,300)&&hasStartTimeEvidence(draft,text))return draft.startTimeEvidence;return undefined;}
// 基础形状检查不承担自然语言理解。
function record(value:unknown):value is Record<string,any>{return typeof value==='object'&&value!==null&&!Array.isArray(value);}
// 字符串长度检查用于有界持久化。
function str(value:unknown,max:number):value is string{return typeof value==='string'&&value.length>0&&value.length<=max;}
// 按UTF-8字节计算完整对象预算。
function bytes(value:unknown):number{return Buffer.byteLength(JSON.stringify(value));}

// 持久化分析只保存已验证合同的业务段落，任意助手正文仍不能进入上下文。
function analysisOf(value:unknown):ScheduleAnalysis|undefined{
  if(!record(value)||value.scope!=='scheduling')return undefined;
  let total=0;const output:any={scope:'scheduling'};
  for(const key of ['observations','suggestions']){if(!Array.isArray(value[key])||value[key].length>6)return undefined;output[key]=[];for(const item of value[key]){if(!record(item)||!str(item.text,600)||!Array.isArray(item.factIds)||!item.factIds.length||item.factIds.some((id:unknown)=>!str(id,500)))return undefined;total+=item.text.length;output[key].push({text:item.text,factIds:[...item.factIds]});}}
  return total<=2000?output:undefined;
}

// 展示文字只作有界历史数据，查询与操作另存结构化事实。
function turnDetails(value:Record<string,any>):Partial<ConversationTurn>{
  const queries=queriesOf(value.queries),operations=operationsOf(value.operations),changes=conversationChangesOf(value.changes);
  const ids=Array.isArray(value.activeEventIds)?value.activeEventIds.filter(publicId).slice(0,50):[];
  return {...(changes.length?{changes}:{}),...(str(value.assistantText,CONVERSATION_LIMITS.assistantChars)?{assistantText:value.assistantText}:{}),...(queries.length?{queries}:{}),...(operations.length?{operations}:{}),...(ids.length?{activeEventIds:[...new Set(ids)]}:{} )};
}
// 裁剪或拒绝结构化记录时，模型必须看到历史不完整标记。
function detailsPartial(value:Record<string,any>):boolean{
  return (value.changes!==undefined&&(!Array.isArray(value.changes)||conversationChangesOf(value.changes).length!==value.changes.length))||
    (value.assistantText!==undefined&&!str(value.assistantText,CONVERSATION_LIMITS.assistantChars))||
    (Array.isArray(value.queries)&&(queriesOf(value.queries).length!==value.queries.length||value.queries.some((q:any)=>Array.isArray(q?.eventIds)&&(q.eventIds.length>50||q.eventIds.some((id:unknown)=>!publicId(id))))))||
    (Array.isArray(value.operations)&&operationsOf(value.operations).length!==value.operations.length);
}
// 活动事件只从实际创建结果或已成功回读的最后修改对象取得。
function activeIds(input:{state:ShortTermStateStore;result:CalendarAgentResponse;action?:CalendarAction;facts?:FeishuCalendarEvent[]}):string[]{
  if(!input.result.ok||!input.result.calendarChanged)return [];
  const state=input.state.snapshot(),facts=input.facts||[];
  if(input.action?.type==='create_events')return (state.recent_event_items||[]).map(e=>e.eventId).filter(id=>publicId(id)&&facts.some(f=>f.id===id));
  const last=state.last_event?.eventId;
  const written=['create_event','create_recurring_event','update_event','create_and_clarify','create_and_propose_schedule','update_and_create_events','confirm_create','confirm_schedule','confirm_plan'].includes(input.action?.type||'');
  return last&&publicId(last)&&written&&facts.some(f=>f.id===last)?[last]:[];
}
