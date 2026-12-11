// 消息回执保存防重放资格及有界的创建核对事实；完整回执不保留大块意图。
import {instant,publicId} from './conversation-records.js';
import {normalizeDecision,type EventDraft} from '../contract/index.js';
import type {FeishuCalendarEvent} from '../calendar/feishu/types.js';
import {calendarEventInterval} from '../calendar/time-interval.js';
export const MAX_TURN_RECEIPTS=128;
export const CREATE_RECOVERY_LIMITS={pending:8,items:20,baseline:1000,bytes:65536} as const;
export type CreateRecovery={items:Array<{event:EventDraft;attempted:boolean;confirmed?:FeishuCalendarEvent;postWriteWarning?:string}>;baselineIds:string[];defaultReminderLeadMinutes?:number[]};
export type TurnReceipt={id:string;messageId:string;status:'executing'|'uncertain'|'complete';completedCount:number;operationCount:number;createdAt:string;createRecovery?:CreateRecovery};
// 恢复时只接受有界编号、明确时间及一致的执行计数；坏意图保留未知回执而不猜测。
export function normalizeTurnReceipts(value:unknown):{receipts:TurnReceipt[];partial:boolean}{
 if(value===undefined)return {receipts:[],partial:false};
 if(!Array.isArray(value))return {receipts:[],partial:true};
 const receipts:TurnReceipt[]=[];let partial=false;
 for(const item of value){
  if(!item||typeof item!=='object'||Array.isArray(item)){partial=true;continue;}
  const v=item as Record<string,any>;
  if(!id(v.id)||!id(v.messageId)||!['executing','uncertain','complete'].includes(String(v.status))||!instant(v.createdAt)||!count(v.completedCount)||!count(v.operationCount)||v.completedCount>v.operationCount){partial=true;continue;}
  const recovery=v.status==='complete'?undefined:normalizeCreateRecovery(v.createRecovery);
  if(v.createRecovery!==undefined&&v.status!=='complete'&&!recovery)partial=true;
  receipts.push({id:v.id,messageId:v.messageId,status:v.status,completedCount:v.completedCount,operationCount:v.operationCount,createdAt:v.createdAt,...(recovery?{createRecovery:recovery}:{})});
 }
 let bytes=0,pending=0;
 for(const receipt of receipts){if(receipt.createRecovery){bytes+=Buffer.byteLength(JSON.stringify(receipt.createRecovery));pending++;if(pending>CREATE_RECOVERY_LIMITS.pending||bytes>CREATE_RECOVERY_LIMITS.bytes){delete receipt.createRecovery;partial=true;}}}
 return {receipts:receipts.slice(-MAX_TURN_RECEIPTS),partial:partial||receipts.length>MAX_TURN_RECEIPTS};
}
// 创建意图只复用已核准的结构化草案，拒绝无限列表与不完整事件事实。
export function normalizeCreateRecovery(value:unknown):CreateRecovery|undefined{
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const v=value as Record<string,any>;
 if(!Array.isArray(v.items)||!v.items.length||v.items.length>CREATE_RECOVERY_LIMITS.items||!Array.isArray(v.baselineIds)||v.baselineIds.length>CREATE_RECOVERY_LIMITS.baseline||v.baselineIds.some((x:unknown)=>typeof x!=='string'||!x||x.length>500))return;
 const items:CreateRecovery['items']=[];
 for(const item of v.items){
  if(!item||typeof item.attempted!=='boolean')return;
  const normalized=normalizeDecision({type:'create_event',event:item.event});
  if(!normalized.ok||normalized.action.type!=='create_event'||item.event.recurrence)return;
  if(item.postWriteWarning!==undefined&&(typeof item.postWriteWarning!=='string'||item.postWriteWarning.length>2000))return;
  const confirmed=item.confirmed;
  if(confirmed!==undefined&&(!item.attempted||typeof confirmed.id!=='string'||!confirmed.id||confirmed.id.length>500||typeof confirmed.title!=='string'||confirmed.title.length>1000||!confirmed.end||!calendarEventInterval(confirmed)))return;
  items.push({event:normalized.action.event,attempted:item.attempted,...(confirmed?{confirmed:structuredClone(confirmed)}:{}),...(item.postWriteWarning?{postWriteWarning:item.postWriteWarning}:{})});
 }
 if(v.defaultReminderLeadMinutes!==undefined&&(!Array.isArray(v.defaultReminderLeadMinutes)||v.defaultReminderLeadMinutes.length>3||v.defaultReminderLeadMinutes.some((x:unknown)=>typeof x!=='number'||!Number.isInteger(x)||x<0||x>10080)))return;
 const result={items,...(v.defaultReminderLeadMinutes?{defaultReminderLeadMinutes:[...v.defaultReminderLeadMinutes]}:{}),baselineIds:[...new Set<string>(v.baselineIds)]};
 return Buffer.byteLength(JSON.stringify(result))<=CREATE_RECOVERY_LIMITS.bytes?result:undefined;
}
// 消息编号不能包含控制字符、供应商地址、首尾空白或无限长内容。
function id(value:unknown):value is string{return publicId(value)&&value.length<=200&&value.trim()===value;}
// 组合操作合同最多四步，计数不能包含小数或隐式字符串。
function count(value:unknown):value is number{return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=4;}
