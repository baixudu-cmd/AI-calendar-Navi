// 本轮决策可先完整读取一次真实日历再继续理解；本模块不执行写入或加载账户配置。
import type {CalendarAdapter} from '../calendar/action-executor.js';
import type {FeishuCalendarEvent} from '../calendar/feishu/types.js';
import {hasCompleteCalendarList} from '../calendar/read-completeness.js';
import type {DecisionClient,DecisionRequest,CalendarDecisionInspection} from '../decision/index.js';
import {normalizeDecision,type EventQuery} from '../contract/index.js';
import {normalizeDialogueQuery} from '../dialogue/contracts.js';

export const DECISION_INSPECTION_LIMITS={maxEvents:50,maxBytes:16*1024} as const;
type InspectionOptions={calendar:CalendarAdapter;setReadPurpose?:(purpose:'support')=>void|(()=>void)};
type FailureCode='invalid_query'|'read_failed'|'incomplete_read'|'invalid_events'|'budget_exceeded'|'repeated_inspection';

// 失败标记沿用现有决策拒绝通路，完整性不足时不把下一步交给可写决策。
function rejected(code:FailureCode){return {action:'__tool_schema_rejected__',decisionInspectionFailure:{code,complete:false,partial:code==='budget_exceeded'||code==='incomplete_read',message:code==='repeated_inspection'?'这次已核对过日历，尚未执行后续修改。':'这次未能完整核对相关日历，尚未执行后续修改。'}};}

// 仅识别独立的检查动作，不能在组合写入中暗藏读取后继续执行。
function isInspection(value:unknown):value is Record<string,unknown>{return !!value&&typeof value==='object'&&!Array.isArray(value)&&(value as Record<string,unknown>).forDecision===true;}

// 组合步骤只能沿用普通查询，不能让检查标记落入后续写入步骤。
function hasNestedInspection(value:unknown):boolean{if(!value||typeof value!=='object')return false;const actions=(value as Record<string,unknown>).actions;return Array.isArray(actions)&&actions.some(isInspection);}

// 投影日历业务字段，既不转发提供商元数据，也不截断备注后假装已完整读取。
function projectEvent(value:unknown):FeishuCalendarEvent|null{
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const item=value as Record<string,unknown>;
 if(typeof item.id!=='string'||!item.id.trim()||typeof item.title!=='string'||!item.title.trim()||typeof item.start!=='string'||!item.start.trim())return null;
 const result:FeishuCalendarEvent={id:item.id,title:item.title,start:item.start};
 for(const key of ['end','location','notes','recurrence'] as const){if(item[key]!==undefined){if(typeof item[key]!=='string')return null;result[key]=item[key];}}
 if(item.busy!==undefined){if(typeof item.busy!=='boolean')return null;result.busy=item.busy;}
 return result;
}

// 检查范围沿用已有日期合同；最多读取一次，不重试或自动扩大日期。
async function inspect(request:DecisionRequest,query:EventQuery,options:InspectionOptions):Promise<CalendarDecisionInspection|ReturnType<typeof rejected>>{
 let result,restore:void|(()=>void)=undefined;
 try{restore=options.setReadPurpose?.('support');result=await options.calendar.listEvents(query);}catch{return rejected('read_failed');}
 finally{if(typeof restore==='function')restore();}
 if(!result.ok)return rejected('read_failed');
 if(!hasCompleteCalendarList(result))return rejected('incomplete_read');
 if(result.data.length>DECISION_INSPECTION_LIMITS.maxEvents)return rejected('budget_exceeded');
 const events:FeishuCalendarEvent[]=[],seen=new Set<string>();
 for(const item of result.data){const event=projectEvent(item);if(!event||seen.has(event.id))return rejected('invalid_events');seen.add(event.id);events.push(event);}
 const inspection:CalendarDecisionInspection={query,events,complete:true,readAt:request.now||new Date().toISOString(),scope:'current_turn',authorityForWrites:false};
 if(Buffer.byteLength(JSON.stringify(inspection),'utf8')>DECISION_INSPECTION_LIMITS.maxBytes)return rejected('budget_exceeded');
 return inspection;
}

// 每个用户请求单独创建包装器；普通查询透明转发，只有独立检查才增加一次模型决策。
export function withDecisionInspection(client:DecisionClient,options:InspectionOptions):DecisionClient{
 let used=false;
 return {...client,async decide(request){
  const first=await client.decide({...request,calendarInspection:undefined});
  if(hasNestedInspection(first))return rejected('invalid_query');
  if(!isInspection(first))return first;
  if(used)return rejected('repeated_inspection');
  used=true;
  const normalized=normalizeDecision(first);
  if(!normalized.ok||normalized.action.type!=='list_events'||normalized.action.forDecision!==true)return rejected('invalid_query');
  const query=normalizeDialogueQuery(normalized.action);
  if(!query)return rejected('invalid_query');
  const inspection=await inspect(request,query,options);
  if('action' in inspection)return inspection;
  const next=await client.decide({...request,calendarInspection:inspection});
  return isInspection(next)||hasNestedInspection(next)?rejected('repeated_inspection'):next;
 }};
}
