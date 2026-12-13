import {copyLocalClock, copyDayOffset, readCopyDate, type CopyClock} from '../contract/copy-date.js';
import {prepareSeedPeriodContext} from './seed-period-context.js';
import {preparePeriodContext} from './period-context.js';
// 微信业务对话保留原文、实际展示和结构化结果；历史数据不授予任何执行权限。
import {resolveContextEvent} from "./business-resolution.js";
import {resolveClarifyDraft,creationFields,validClarifyDuration,validUnqualifiedStartTime,validClarifyWindow,draftPeriodEvidence,type ClarifyEventDraft} from '../contract/clarify-draft.js';
import {bindConfirmationCall} from './confirmation-context.js';
import {getPreparedToolMetadata,setPreparedToolMetadata,issueBareClockEvidence,type BareClockEvidence} from './prepared-tool.js';
import {filterWatchlistGroup,WATCHLIST_GROUPS} from '../watchlist-pullback/groups.js';
import {CLOCK_INTERPRETATION_POLICY} from '../config/clock-policy.js';
import {reconcilePendingContext} from './pending-context.js';
import {continuationPendingAfterOutcome} from './continuation-outcome.js';
import {isScheduleChoiceQuestion} from './choice-clarification.js';
export {reconcilePendingContext,retainUncertainContext} from './pending-context.js';
export {reconcileChoiceQuestions} from './choice-clarification.js';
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
export type ConversationTurn={id:string;text:string;actionType:string;status:'complete'|'failed'|'changed';time?:string;assistantText?:string;queries?:ConversationQueryRecord[];operations?:ConversationOperationRecord[];activeEventIds?:string[];resolvedCleanupSource?:string;analysis?:ScheduleAnalysis;changes?:ConversationChange[];facts:ConversationFact[]};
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
  const source=normalizeConversation(reconcilePendingContext(state).conversation_context)||{version:1 as const,turns:[],pending:[],partial:false};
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
export function recordConversationTurn(input:{state:ShortTermStateStore;id:string;text:string;now?:string;action?:CalendarAction;result:CalendarAgentResponse;facts?:FeishuCalendarEvent[];changes?:ConversationChange[];factsPartial?:boolean;continuationId?:string;timeEvidence?:string;evidenceSourceText?:string;queries?:ConversationQueryRecord[];operations?:(ConversationOperationRecord & {clarification?:PendingClarificationState})[];rankedIds?:string[];resolvedCleanupSource?:string}):void{
  if(!input.action||input.action.type==='scope_decline'||['rejected','scope_decline'].includes(input.result.actionType))return;
  const current=normalizeConversation(input.state.snapshot().conversation_context)||{version:1 as const,turns:[],pending:[],partial:false};
  if(current.turns.some(t=>t.id===input.id))return;
  const changed=input.result.calendarChanged===true;
  const operations=input.operations??[{id:input.id,type:input.result.actionType,ok:input.result.ok,calendarChanged:changed}];
  const turn:ConversationTurn={id:input.id,text:input.text.slice(0,2000),actionType:input.result.actionType,status:input.result.ok?'complete':changed?'changed':'failed',...(input.now?{time:input.now}:{}),...turnDetails({assistantText:input.result.reply,queries:input.queries,operations,changes:input.changes,activeEventIds:activeIds(input),resolvedCleanupSource:input.resolvedCleanupSource}),...(analysisOf(input.result.analysis)?{analysis:analysisOf(input.result.analysis)}:{}),facts:(input.facts||[]).map(factOf).filter((f):f is ConversationFact=>!!f).slice(-50)};
  let pending=current.pending;
  const clarification=input.state.snapshot().pending_clarification;
  if(input.result.ok && input.action.type === 'dismiss_context' && !input.continuationId)
    pending = pending.filter(item => item.status === 'uncertain');
  else pending = continuationPendingAfterOutcome(pending,input.continuationId,input.result);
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
  // 补钟点时 timeEvidence 可能仍为空。按这条草案自己的证据选原文，避免沿用最初没有钟点的消息。
  const clock = draft.unqualifiedStartTime;
  const newClock = clock && hasStartTimeEvidence(
    { startTime: clock, startTimeEvidence: draft.startTimeEvidence }, suppliedText, { allowAmbiguousPeriod: true }
  );
  const sourceText = previous && !newClock && evidence === previous.timeEvidence ? previous.sourceText : suppliedText;
  const item:ConversationPending={id,question:clarification.question,...(clarification.responseMode?{responseMode:clarification.responseMode}:{}),missing:[...clarification.missing],draft,sourceText,...(evidence?{timeEvidence:evidence}:{})};
  return [...pending.filter(previous=>previous.id!==id),item];
}
// 续接只允许引用当前未解决编号；继承旧字段时不会借用其他事项的原文。
export function prepareConversationToolCall(value:unknown,request:{text:string;state:ShortTermState} & CopyClock):{value:any;sourceText:string;continuationId?:string;timeEvidence?:string;bareClockEvidence?:BareClockEvidence}{
  if(!record(value)||!record(value.arguments))return {value,sourceText:request.text};
  if(typeof value.toolName === 'string')
    value=bindConfirmationCall({...value,toolName:value.toolName,arguments:value.arguments},request.state,request.now);
  if(record(value)&&value.toolName==='calendar.update_event'&&value.arguments?.target?.kind==='context_event'&&!resolveContextEvent(request.state,value.arguments.target.ref,request.now))throw Error('日程选择已失效，请重新核对。');
  if(!record(value)||!record(value.arguments))throw Error("对话工具参数无效");
  if(value.toolName==='calendar.plan_range'&&value.arguments.contextRef==='pending_plan'){const plan=request.state.pending_plan;if(!plan||plan.status!=='draft')throw Error('没有可继续修改的待确认方案。');return {value:{...value,arguments:{...value.arguments,startDate:value.arguments.startDate??plan.startDate,endDate:value.arguments.endDate??plan.endDate}},sourceText:request.text};}
  if(value.toolName==='assistant.compose_turn'){
    if(!Array.isArray(value.arguments.steps)||value.arguments.steps.length>4)throw Error('组合要求超过范围');
    const continuations = new Set<string>();
    const steps = value.arguments.steps.map((step:unknown) => {
      if(record(step)){
        const id = record(step.arguments) ? step.arguments.continuationId : undefined;
        if(typeof id === 'string'){
          if(continuations.has(id)) throw Error('同一待补事项在本轮只能处理一次，请合并补充或修改。');
          continuations.add(id);
        }
        if(step.toolName === 'assistant.compose_turn') throw Error('不能嵌套组合要求');
      }
      const prepared = prepareConversationToolCall(step,request);
      if(record(prepared.value))setPreparedToolMetadata(prepared.value,prepared);
      return prepared.value;
    });
    return {value:{...value,arguments:{...value.arguments,steps}},sourceText:request.text};
  }
  const args = { ...value.arguments };
  // 创建草案和追问都能携带续接编号。统一在此绑定，避免同一草案被登记两次。
  if (value.toolName === 'assistant.clarify' && record(args.createDraft) && args.createDraft.continuationId !== undefined) {
    const { continuationId, ...draft } = args.createDraft;
    if (args.continuationId !== undefined && args.continuationId !== continuationId)
      throw Error('追问和草案指向了不同的事项。');
    args.continuationId = continuationId;
    args.createDraft = draft;
  }
  const id = args.continuationId;
  // 编号和分组必须指向同一真实事项，参数矛盾交回模型循环更正。
  if(['assistant.manage_todos','calendar.propose_schedule'].includes(String(value.toolName)) && record(args.target)){
    const {seedId,group:groupId} = args.target;
    const group = WATCHLIST_GROUPS.find(entry => entry.id === groupId);
    if(typeof seedId === 'string' && group){
      const item = [...(request.state.seed_items || []), ...(request.state.shelved_seed_items || [])].find(entry => entry.seedId === seedId);
      if(item && !filterWatchlistGroup([item],group.id).length){
        const actual = WATCHLIST_GROUPS.find(entry => filterWatchlistGroup([item],entry.id).length);
        if(actual)throw Error('指定事项当前属于“' + actual.label + '”（' + actual.id + '），请保留原来源编号并核对分组，不要换成其他事项。');
      }
    }
  }
  if(value.toolName === 'assistant.clarify' && isScheduleChoiceQuestion(args) && !request.state.pending_schedule?.options.length)
    throw Error('当前没有可选择的排程方案，请核对原事项或重新推荐时间。');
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
  if(typeof id!=='string'||!['calendar.create_event','calendar.create_reminder','assistant.clarify','assistant.remember_todo','assistant.dismiss_context'].includes(String(value.toolName)))throw Error('续接编号只能用于补全当前事项。');
  const context = buildConversationContext(request.state);
  const pending = context.pending.find(p=>p.id===id);
  if(!pending)throw Error('该待补事项已结束或无法找到，请核对当前事项。');
  if(pending.confirmationExpired && !['assistant.dismiss_context','assistant.remember_todo'].includes(String(value.toolName)) && (value.toolName!=='assistant.clarify'||!Array.isArray(args.missing)||!args.missing.includes('confirmed')))throw Error('旧确认已过期，请重新核对草案并等待确认。');
  if(pending.status==='uncertain')throw Error('该事项已有写入但结果待核对，请先查询日历，不得重复创建。');
  // 数字只能补钟点，不能跳过草案确认。
  if(pending.missing.includes('confirmed') && ['calendar.create_event','calendar.create_reminder'].includes(String(value.toolName)) && /^[0-9]{1,2}$/.test(request.text.trim().normalize('NFKC')))
    throw Error('这条草案仍待确认，数字补充不代表确认创建。');
  delete args.continuationId;
  if(value.toolName === 'assistant.dismiss_context')return {value:{...value,arguments:args},sourceText:request.text,continuationId:id};
  if(value.toolName === 'assistant.remember_todo'){
    const inherited:Record<string,unknown> = {};
    for(const key of ['title','date','durationMinutes','notes','preferredWindow'] as const){
      if(pending.draft[key] !== undefined)inherited[key] = pending.draft[key];
    }
    return {value:{...value,arguments:{...inherited,...args}},sourceText:pending.sourceText+'\n'+request.text,continuationId:id};
  }
  const isClarify=value.toolName==='assistant.clarify';
  if(isClarify && args.responseMode === undefined && (pending.responseMode === 'hold' || pending.responseMode === 'review'))args.responseMode = pending.responseMode;
  const supplied=isClarify?(record(args.createDraft)?args.createDraft:{}):args;
  const periodReply = pending.missing.includes('timePeriod') && pending.draft.unqualifiedStartTime
    ? periodReplyDate(request, pending.draft) : undefined;
  const continuationFields = periodReply ? { ...supplied, date: periodReply.date } : supplied;
  // 选次日上午时，模型可能只回传日期。沿用同一份已核对的钟点，后续仍校验原文。
  if (!isClarify && periodReply?.dateOnly && periodReply.nextMorning && supplied.startTime === undefined)
    continuationFields.startTime = pending.draft.unqualifiedStartTime;
  const merged = resolveClarifyDraft(pending.draft, continuationFields);
  const bareClock = qualifyBareClock(request,pending,context,supplied,isClarify ? args.responseMode : undefined,isClarify);
  if(bareClock){
    const raw = request.text.trim();
    merged.startTimeEvidence = raw;
    const prepared = {...value,arguments:isClarify ? {...args,createDraft:merged} : creationFields(merged)};
    return {value:prepared,sourceText:raw,continuationId:id,timeEvidence:raw,bareClockEvidence:bareClock};
  }
  // 时段补充只合并当前被选中的待补原文，不借用其他事项的历史时刻。
  let sourceText=request.text;
  if(!pending.missing.includes('timePeriod')&&!pending.draft.unqualifiedStartTime&&validClarifyWindow(pending.draft.preferredWindow)&&supplied.startTime!==undefined&&!(typeof supplied.startTimeEvidence==='string'&&/凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚|晚/.test(supplied.startTimeEvidence)&&hasStartTimeEvidence({...merged,startTimeEvidence:supplied.startTimeEvidence},request.text))){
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
      // 本轮有新钟点就不能借旧钟点拼出另一种安排。
      if(/(?:[0-9]{1,2}|[零一二两三四五六七八九十]{1,3})(?::[0-9]{2}|点)/.test(request.text))
        throw Error('请用本轮明确的完整时刻核对，不沿用旧钟点代替新要求。');
      // 单独回答日期只可选中已经展示的次日上午。其他短答必须给出时段。
      const currentEvidence = request.text;
      if (periodReply?.dateOnly) {
        if (!periodReply.nextMorning || merged.startTime !== hint)
          throw Error('日期已明确，上午、下午还是晚上？');
      } else if (!/凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚|今晚|明晚|am|pm/iu.test(currentEvidence)) {
        throw Error('上午、下午还是晚上？');
      }
      const joinedEvidence=pending.draft.startTimeEvidence+'\n'+currentEvidence;
      if(joinedEvidence.length>2000||!hasStartTimeEvidence({...merged,startTimeEvidence:joinedEvidence},joinedEvidence))throw Error('上午、下午还是晚上？');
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
// 模型已选择续接后，只解析独立日期与时段。日期运算使用本轮业务时区，避免跨日保留旧日期。
function periodReplyDate(request: CopyClock & { text: string }, draft: ClarifyEventDraft) {
  const local = copyLocalClock(request);
  if (!local || !draft.unqualifiedStartTime) return;
  const raw = request.text.normalize('NFKC').replace(/\s+/gu, '').replace(/[。!]+$/u, '');
  const period = /(?:凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|下午|中午|傍晚|晚上|夜晚)$/u.exec(raw);
  const day = period ? raw.slice(0, period.index) : raw;
  const date = raw === '今晚' ? local.date : raw === '明早' || raw === '明晚'
    ? copyDayOffset(local.date, 1) : readCopyDate(day, request);
  if (!date) return;
  const hour = Number(draft.unqualifiedStartTime.slice(0, 2));
  const now = local.time.slice(0, 5);
  const nextMorning = (!draft.date || draft.date === local.date) && date === copyDayOffset(local.date, 1)
    && hour < 12 && draft.unqualifiedStartTime <= now && now < String(hour + 12) + draft.unqualifiedStartTime.slice(2);
  return { date, dateOnly: day === raw && raw !== '今晚' && raw !== '明早' && raw !== '明晚', nextMorning };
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
  return {...(changes.length?{changes}:{}),...(str(value.assistantText,CONVERSATION_LIMITS.assistantChars)?{assistantText:value.assistantText}:{}),...(queries.length?{queries}:{}),...(operations.length?{operations}:{}),...(ids.length?{activeEventIds:[...new Set(ids)]}:{}), ...(str(value.resolvedCleanupSource,200)&&{resolvedCleanupSource:value.resolvedCleanupSource})};
}
// 裁剪或拒绝结构化记录时，模型必须看到历史不完整标记。
function detailsPartial(value:Record<string,any>):boolean{
  return (value.changes!==undefined&&(!Array.isArray(value.changes)||conversationChangesOf(value.changes).length!==value.changes.length))||
    (value.assistantText!==undefined&&!str(value.assistantText,CONVERSATION_LIMITS.assistantChars))||
    (Array.isArray(value.queries)&&(queriesOf(value.queries).length!==value.queries.length||value.queries.some((q:any)=>Array.isArray(q?.eventIds)&&(q.eventIds.length>50||q.eventIds.some((id:unknown)=>!publicId(id))))))||
    (Array.isArray(value.operations)&&operationsOf(value.operations).length!==value.operations.length);
}
// 活动事件只从实际创建结果或已成功回读的最后修改对象取得。
function activeIds(input:{state:ShortTermStateStore;result:CalendarAgentResponse;action?:CalendarAction;facts?:FeishuCalendarEvent[];rankedIds?:string[]}):string[]{
  if(input.result.ok && input.result.actionType === 'duration_comparison' && input.rankedIds)
    return input.rankedIds.filter(id => publicId(id) && input.facts?.some(event => event.id === id));
  if(!input.result.ok||!input.result.calendarChanged)return [];
  const state=input.state.snapshot(),facts=input.facts||[];
  if(input.action?.type==='create_events')return (state.recent_event_items||[]).map(e=>e.eventId).filter(id=>publicId(id)&&facts.some(f=>f.id===id));
  const last=state.last_event?.eventId;
  const written=['create_event','create_recurring_event','update_event','create_and_clarify','create_and_propose_schedule','update_and_create_events','confirm_create','confirm_schedule','confirm_plan'].includes(input.action?.type||'');
  return last&&publicId(last)&&written&&facts.some(f=>f.id===last)?[last]:[];
}

// 只有唯一、只缺钟点的稳定待补事项才能解释纯数字；动作仍由模型选择。
function qualifyBareClock(request:{text:string;state:ShortTermState} & CopyClock, pending:ConversationPending, context:ConversationState,
    supplied:Record<string,unknown>, responseMode:unknown, isClarify:boolean):BareClockEvidence|undefined {
    const candidate = bareClockCandidate(request, context, responseMode, isClarify);
    if (!candidate || candidate.continuationId !== pending.id || supplied.startTime !== candidate.startTime ||
        supplied.startTimeEvidence !== undefined && supplied.startTimeEvidence !== candidate.startTimeEvidence)
        return;
    return issueBareClockEvidence(candidate.startTimeEvidence, candidate.startTime, pending.id);
}

// 微信决策提示与执行端使用相同的候选值。只有执行端能签发时间证据。
export function bareClockCandidate(request: { text: string; state: ShortTermState } & CopyClock,
    context: ConversationState, responseMode?: unknown, isClarify = false) {
    const raw = request.text.trim(), digits = raw.normalize('NFKC');
    const [pending] = context.pending;
    if (!pending) return;
    const heldDraft = isClarify && (pending.responseMode === 'hold' || pending.responseMode === 'review') && responseMode === pending.responseMode;
    if (!/^[0-9]{1,2}$/.test(digits) || Number(digits) > 23 || context.partial || context.pending.length !== 1 || pending.status || pending.confirmationExpired || !pending.missing.includes('startTime') || pending.missing.some(field => field !== 'startTime' && !(heldDraft && field === 'confirmed')) || pending.draft.startTime !== undefined || !pending.draft.title || !pending.draft.date)
        return;
    // 暂存或预览只准补回同种草案，不把数字短答当成创建许可。
    if ((pending.responseMode === 'hold' || pending.responseMode === 'review') && !heldDraft)
        return;
    const state = request.state;
    if (state.pending_plan || state.pending_delete || state.pending_conflict || state.pending_resolution ||
        state.pending_image_draft || state.pending_memory) return;
    const schedule = state.pending_schedule;
    // 同一草案附带的单个建议不遮住用户自己的钟点。与方案编号重合时仍不做推断。
    if (schedule && (schedule.suggestedForClarification !== pending.id || !pending.draft.preferredWindow ||
        schedule.options.length !== 1 || schedule.options[0].optionNumber === Number(digits))) return;
    let hour = Number(digits);
    if (!/^0[0-9]$/.test(digits)) {
        const window = pending.draft.preferredWindow;
        if (window === 'morning') {
            if (hour >= 12)
                return;
        }
        else if (window === 'afternoon') {
            if (hour >= 1 && hour <= 11)
                hour += 12;
            if (hour < 12 || hour > 23)
                return;
        }
        else if (window === 'evening') {
            if (hour >= 5 && hour <= 11)
                hour += 12;
            if (hour < 17 || hour > 23)
                return;
        }
        else if (CLOCK_INTERPRETATION_POLICY.colloquialAfternoonHours.includes(hour))
            hour += 12;
        else if (CLOCK_INTERPRETATION_POLICY.ambiguousEarlyHours.includes(hour))
            return;
    }
    const startTime = String(hour).padStart(2, '0') + ':00';
    const local = copyLocalClock(request);
    if (local && pending.draft.date === local.date && startTime < local.time.slice(0, 5)) return;
    return { startTime, startTimeEvidence: raw, continuationId: pending.id };
}
