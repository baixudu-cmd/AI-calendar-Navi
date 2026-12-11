// 长期业务记忆只接受有限结构，不能保存自由指令或管理信息。
export type ConfirmedBusinessMemory={kind:'alias';entityKind:'organization'|'person'|'project';alias:string;canonical:string}|{kind:'time_window';scope:'meetings'|'planning';subject?:string;window:'morning'|'afternoon'|'evening';mode:'prefer'|'avoid'}|{kind:'time_boundary';scope:'meetings'|'planning';subject?:string;earliestStart?:string;latestEnd?:string};
export type MemoryAction={type:'manage_memory';operation:'list'|'propose'|'revoke';entryId?:string;memory?:ConfirmedBusinessMemory}|{type:'confirm_memory';confirmationRef:string;confirmed:boolean};
export type PendingMemory={id:string;operation:'save'|'revoke';entryId?:string;expectedRevision?:number;memory?:ConfirmedBusinessMemory;createdAt:string;expiresAt:number};
export type MemoryListItem={itemNumber:number;entryId:string;revision:number;label:string};
// 仅受控业务错误可直接展示，底层文件异常不能携带路径或凭据。
export class ConfirmedMemoryError extends Error{}
// 显示列表的编号只映射真实记忆ID，后续变更仍须重新预览确认。
export function normalizeMemoryList(value:unknown):MemoryListItem[]{if(!Array.isArray(value)||value.length>20)return [];const output:MemoryListItem[]=[];for(const item of value){if(!shape(item,['itemNumber','entryId','revision','label'])||item.itemNumber!==output.length+1||!memoryId(item.entryId)||!Number.isSafeInteger(item.revision)||item.revision<1||typeof item.label!=='string'||item.label.length>300||/https?:|[\x00-\x1f]/.test(item.label))return [];output.push({itemNumber:item.itemNumber,entryId:item.entryId,revision:item.revision,label:item.label});}return output;}

// 严格字段校验避免扩展正文、路径或权限混入持久化。
export function shape(value:unknown,keys:string[]):value is Record<string,any>{return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));}
// 名称仅用于业务实体；拒绝协议、凭据、工具和管理指令。
function term(value:unknown):value is string{return typeof value==='string'&&value.trim()===value&&Array.from(value).length>=2&&Array.from(value).length<=60&&/^[\p{L}\p{N} .&·（）()+_-]+$/u.test(value)&&!/(?:服务器|系统提示|提示词|密钥|令牌|模型|管理员|执行命令|忽略.*(?:指令|规则)|https?|Bearer|access_token|refresh_token|api_key|password|sk-)/i.test(value);}
// 记忆不含自由文本偏好，历史频率不会自动通过此合同。
export function normalizeBusinessMemory(value:unknown):ConfirmedBusinessMemory|undefined{
 if(shape(value,['kind','entityKind','alias','canonical'])&&value.kind==='alias'&&['organization','person','project'].includes(value.entityKind)&&term(value.alias)&&term(value.canonical)&&value.alias.normalize('NFKC').toLowerCase()!==value.canonical.normalize('NFKC').toLowerCase())return {kind:'alias',entityKind:value.entityKind,alias:value.alias,canonical:value.canonical};
 if(shape(value,['kind','scope','window','mode','subject'])&&value.kind==='time_window'&&['meetings','planning'].includes(value.scope)&&['morning','afternoon','evening'].includes(value.window)&&['prefer','avoid'].includes(value.mode)&&(value.subject===undefined||term(value.subject)))return {kind:'time_window',scope:value.scope,window:value.window,mode:value.mode,...(value.subject!==undefined?{subject:value.subject}:{})};
 if(shape(value,['kind','scope','subject','earliestStart','latestEnd'])&&value.kind==='time_boundary'&&['meetings','planning'].includes(value.scope)&&(value.subject===undefined||term(value.subject))&&(value.earliestStart!==undefined||value.latestEnd!==undefined)&&(value.earliestStart===undefined||clock(value.earliestStart))&&(value.latestEnd===undefined||clock(value.latestEnd))&&(!value.earliestStart||!value.latestEnd||value.earliestStart<value.latestEnd))return {kind:'time_boundary',scope:value.scope,...(value.subject!==undefined?{subject:value.subject}:{}),...(value.earliestStart!==undefined?{earliestStart:value.earliestStart}:{}),...(value.latestEnd!==undefined?{latestEnd:value.latestEnd}:{})};
}
// 时刻只表达当天边界，不能携带自然语言规则或时区指令。
function clock(value:unknown):value is string{return typeof value==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);}
// 公开编号不携带路径、URL或任意原文。
export function memoryId(value:unknown):value is string{return typeof value==='string'&&/^[a-zA-Z0-9:_-]{1,100}$/.test(value);}
// 时间必须明确时区并对应实际日历日期。
export function memoryTime(value:unknown):value is string{if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)||!Number.isFinite(Date.parse(value)))return false;return new Date(value.slice(0,10)+'T00:00:00Z').toISOString().slice(0,10)===value.slice(0,10);}
// 预览只保留结构化变更，重启恢复也不能把坏对象当作确认目标。
export function normalizePendingMemory(value:unknown):PendingMemory|undefined{
 if(!shape(value,['id','operation','entryId','expectedRevision','memory','createdAt','expiresAt'])||!memoryId(value.id)||!['save','revoke'].includes(value.operation)||!memoryTime(value.createdAt)||!Number.isSafeInteger(value.expiresAt)||value.expiresAt<=Date.parse(value.createdAt)||value.expiresAt-Date.parse(value.createdAt)>600000)return;
 if(value.entryId!==undefined&&(!memoryId(value.entryId)||!Number.isSafeInteger(value.expectedRevision)||value.expectedRevision<1))return;
 if(value.entryId===undefined&&value.expectedRevision!==undefined)return;
 const memory=normalizeBusinessMemory(value.memory);if(value.operation==='save'&&!memory||value.operation==='revoke'&&(!value.entryId||value.memory!==undefined))return;
 return {id:value.id,operation:value.operation,createdAt:value.createdAt,expiresAt:value.expiresAt,...(value.entryId?{entryId:value.entryId,expectedRevision:value.expectedRevision}:{}),...(memory?{memory}:{})};
}
// 模型只选择结构化业务动作，不用关键词触发记忆写入。
export function normalizeMemoryAction(type:string,value:unknown):MemoryAction|undefined{
 if(type==='confirm_memory'&&shape(value,['type','confirmationRef','confirmed'])&&memoryId(value.confirmationRef)&&typeof value.confirmed==='boolean')return {type,confirmationRef:value.confirmationRef,confirmed:value.confirmed};
 if(type!=='manage_memory'||!shape(value,['type','operation','entryId','memory']))return;
 if(value.operation==='list'&&value.entryId===undefined&&value.memory===undefined)return {type,operation:'list'};
 if(value.entryId!==undefined&&!memoryId(value.entryId))return;
 if(value.operation==='revoke'&&value.entryId&&value.memory===undefined)return {type,operation:'revoke',entryId:value.entryId};
 const memory=normalizeBusinessMemory(value.memory);if(value.operation==='propose'&&memory)return {type,operation:'propose',memory,...(value.entryId?{entryId:value.entryId}:{})};
}
