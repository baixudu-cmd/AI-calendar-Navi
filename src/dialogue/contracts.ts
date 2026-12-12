// 对话操作只组合既有受控业务能力，不接受任意程序或嵌套执行。
import {getPreparedToolMetadata,setPreparedToolMetadata} from "../state/prepared-tool.js";
import type {CalendarAction,ContractResult,EventQuery} from '../contract/index.js';
export type ConversationReplyArguments={kind:'acknowledge';query?:never}|{kind:'discuss';query?:EventQuery};
export type DialogueAction=({type:'review_agenda'}&EventQuery)|({type:'conversation_reply'}&ConversationReplyArguments)|{type:'compose_turn';actions:CalendarAction[]};
export const COMPOSABLE_ACTIONS=new Set(['update_event','create_event','create_recurring_event','create_events','remember_todo','list_events','review_agenda','clarify']);
// 日期范围必须真实且有界；无日期不能被解释为全部历史。
export function normalizeDialogueQuery(value:unknown):EventQuery|null{if(!value||typeof value!=='object'||Array.isArray(value))return null;const v=value as any;const date=(s:unknown)=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;if(v.date!==undefined)return date(v.date)&&v.range===undefined?{date:v.date}:null;if(v.range&&date(v.range.startDate)&&date(v.range.endDate)&&v.range.endDate>=v.range.startDate&&Date.parse(v.range.endDate)-Date.parse(v.range.startDate)<=30*86400000)return {range:{startDate:v.range.startDate,endDate:v.range.endDate}};return null;}
// 组合里只允许一次单场改期，先定位原日程，再处理独立的待办和追问。
// 新建并改期有单独的执行器，不能借组合入口绕过其回读和冲突检查。
export function validComposedReschedule(actions: CalendarAction[]): boolean {
  if (!actions.some(action => action.type === 'update_event')) return true;
  const [first, ...remaining] = actions;
  return first.type === 'update_event' && !first.adjustment &&
    !!(first.patch.startTime || first.patch.date) &&
    Object.keys(first.patch).every(key => key === 'date' || key === 'startTime') &&
    remaining.length > 0 && remaining.every(action =>
      action.type === 'remember_todo' && !action.autoSchedule ||
      action.type === 'clarify' && !action.resolution && action.missing.length > 0 &&
        action.missing.every(field => field === 'date' || field === 'startTime'));
}

// 只接受一层、最多四步且最多五场直接创建，确认和删除沿用独立流程。
export function normalizeDialogueAction(value:Record<string,unknown>,normalize:(v:unknown)=>ContractResult):ContractResult{const bad=():ContractResult=>({ok:false,reason:'malformed_decision',message:'本轮业务要求还无法核对，尚未执行，请分别说明要处理的事项。'});if(value.type==='review_agenda'){const query=normalizeDialogueQuery(value);return query?{ok:true,action:{type:'review_agenda',...query}}:bad();}if(value.type==='conversation_reply'){const action=normalizeConversationReply(value);return action?{ok:true,action}:bad();}if(!Array.isArray(value.actions)||!value.actions.length||value.actions.length>4)return bad();const actions:CalendarAction[]=[];const seen=new Set<string>();let creates=0,clarifying=false;for(const raw of value.actions){if(!raw||typeof raw!=='object'||!COMPOSABLE_ACTIONS.has((raw as any).type))return bad();if((raw as any).type==='clarify')clarifying=true;else if(clarifying)return bad();const result=normalize(raw);if(!result.ok||!COMPOSABLE_ACTIONS.has(result.action.type))return bad();const action=result.action;const meta=getPreparedToolMetadata(raw);if(meta)setPreparedToolMetadata(action,meta);const events=action.type==='create_events'?action.events:action.type==='create_event'||action.type==='create_recurring_event'?[action.event]:[];creates+=events.length;if(creates>5)return bad();for(const event of events){const key=JSON.stringify([event.title,event.date,event.startTime]);if(seen.has(key))return bad();seen.add(key);}actions.push(action);}
  if (!validComposedReschedule(actions)) return bad();
  return { ok: true, action: { type: 'compose_turn', actions } };
}

// 讨论可声明本轮实际日期焦点；简短应答不读取，查询不接收任何写入字段。
export function normalizeConversationReply(value:Record<string,unknown>):({type:'conversation_reply'}&ConversationReplyArguments)|null{
 if(value.kind==='acknowledge')return value.query===undefined?{type:'conversation_reply',kind:'acknowledge'}:null;
 if(value.kind!=='discuss')return null;
 if(value.query===undefined)return {type:'conversation_reply',kind:'discuss'};
 if(!value.query||typeof value.query!=='object'||Array.isArray(value.query))return null;
 const raw=value.query as Record<string,unknown>;
 if(Object.keys(raw).some(key=>!['date','range'].includes(key)))return null;
 if(raw.range!==undefined){if(!raw.range||typeof raw.range!=='object'||Array.isArray(raw.range)||Object.keys(raw.range).some(key=>!['startDate','endDate'].includes(key)))return null;}
 const query=normalizeDialogueQuery(raw);return query?{type:'conversation_reply',kind:'discuss',query}:null;
}
