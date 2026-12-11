// 引用迁移只替换调用方给出的精确事件与待办编号，不按名称自动合并对象。
import {hash} from './contracts.mjs';
const EVENT_KEYS=new Set(['eventId','providerEventId','existingEventId','recurringSeriesId','parentSeriesId','instanceId']);
const EVENT_ARRAYS=new Set(['eventIds','factIds','activeEventIds','partialDeletedEventIds','deletedEventIds','baselineIds','createdEventIds']);
// 旧上下文ref与新目录事件一一重建，避免模型拿旧ref操作另一对象。
function contextRef(id){return 'event-ref:'+hash(id).slice(0,24);}
// 缺少映射时保留原值并登记人工核对，不隐式丢弃或猜一个同名事件。
export function rewriteReferences(value,{events,seeds},path='snapshot'){
 const missing=[],contexts=new Map([...events].map(([oldId,ref])=>[contextRef(oldId),contextRef(ref)]));
 const event=(id,where)=>{if(typeof id!=='string')return id;const ref=events.get(id);if(!ref){missing.push({path:where,kind:'event',originalId:id});return id;}return ref;};
 const seed=(id,where)=>{if(typeof id!=='string')return id;const ref=seeds.get(id);if(!ref&&!id.startsWith('seed_'))return id;if(!ref){missing.push({path:where,kind:'todo',originalId:id});return id;}return ref;};
 // 只从结构化键判断引用类型，不分析用户句子或执行旧指令。
 function walk(item,where,key){if(Array.isArray(item)){if(EVENT_ARRAYS.has(key))return item.map((id,index)=>event(id,where+'['+index+']'));if(key==='sourceIds')return item.map((id,index)=>seed(id,where+'['+index+']'));return item.map((child,index)=>walk(child,where+'['+index+']'));}if(item&&typeof item==='object'){const out={};for(const [field,child]of Object.entries(item)){const childPath=where+'.'+field;if(EVENT_KEYS.has(field))out[field]=event(child,childPath);else if(field==='id'&&typeof item.title==='string'&&typeof item.start==='string')out[field]=event(child,childPath);else if(field==='seedId')out[field]=seed(child,childPath);else out[field]=walk(child,childPath,field);}return out;}if(typeof item==='string'&&item.startsWith('event-ref:')){const mapped=contexts.get(item);if(!mapped){missing.push({path:where,kind:'context_ref',originalId:item});return item;}return mapped;}return item;}
 return {value:walk(value,path),missing};
}
// 原回执状态逐一保留；这个统计只供审阅，绝不把未知记录改为完成。
export function unknownCount(value){let count=0;function walk(item){if(Array.isArray(item)){for(const child of item)walk(child);return;}if(!item||typeof item!=='object')return;if(['uncertain','unknown','executing','processing'].includes(item.status)||item.deliveryUncertain===true)count++;for(const child of Object.values(item))walk(child);}walk(value);return count;}
