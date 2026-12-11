// 查询、回执和过期确认的白名单投影，供对话持久化与模型历史共用。
import type {EventDraft,EventQuery} from '../contract/index.js';

export const CONVERSATION_LIMITS={turns:20,pending:20,contextBytes:24576,storageBytes:262144,assistantChars:6000,queries:20,eventIds:50,operations:100,expiredConfirmations:20,confirmationIdleMs:86400000,discussionRetentionMs:90*86400000} as const;
export type ConversationQueryRecord={query:EventQuery;ok:boolean;complete:boolean;readAt:string;eventIds:string[];purpose:'answer'|'validation'|'support';beforeWrite?:boolean;source?:string};
export type ConversationOperationRecord={id:string;type:string;ok:boolean;calendarChanged?:boolean};
export type ExpiredConfirmation={kind:'delete'|'conflict'|'schedule'|'image'|'clarification';expiredAt:string;items:Partial<EventDraft>[]};
export type ConversationDiscussion={range?:{startDate:string;endDate:string};activeEventIds:string[];historical:true;queryOk?:boolean;complete?:boolean;readAt?:string;source?:string};

// 基础类型检查不会解释任何自然语言。
function record(value:unknown):value is Record<string,any>{return !!value&&typeof value==='object'&&!Array.isArray(value);}
// 业务编号不得含供应商地址或控制字符。
export function publicId(value:unknown):value is string{return typeof value==='string'&&value.length>0&&value.length<=500&&!/https?:\/\/|[\x00-\x1f\x7f]/i.test(value);}
// 日期必须对应实际日历中的一天。
function date(value:unknown):value is string{return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;}
// 读取时间必须明确时区，不能把旧显示时刻编造成准确日期。
export function instant(value:unknown):value is string{return typeof value==='string'&&value.length<=100&&/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));}
// 只保留实际查询范围，不传递任意参数或鉴权字段。
export function queryOf(value:unknown):EventQuery|undefined{
  if(!record(value))return;
  if(date(value.date))return {date:value.date};
  if(record(value.range)&&date(value.range.startDate)&&date(value.range.endDate)&&value.range.endDate>=value.range.startDate)return {range:{startDate:value.range.startDate,endDate:value.range.endDate}};
}
// 无法完整保存事件编号时明确降低完整性，不能保存成完整空查询。
export function queriesOf(value:unknown):ConversationQueryRecord[]{
  if(!Array.isArray(value))return [];
  return value.slice(-CONVERSATION_LIMITS.queries).flatMap(item=>{
    if(!record(item))return [];const query=queryOf(item.query);
    if(!query||typeof item.ok!=='boolean'||typeof item.complete!=='boolean'||!instant(item.readAt)||!['answer','validation','support'].includes(item.purpose)||!Array.isArray(item.eventIds))return [];
    const ids=item.eventIds.filter(publicId),complete=item.ok&&item.complete&&ids.length===item.eventIds.length&&ids.length<=CONVERSATION_LIMITS.eventIds;
    const source=typeof item.source==='string'&&/^[\w .:-]{1,100}$/.test(item.source)&&!item.source.includes('://')?item.source:undefined;
    return [{query,ok:item.ok,complete,readAt:item.readAt,eventIds:[...new Set(ids)].slice(0,CONVERSATION_LIMITS.eventIds),purpose:item.purpose,...(typeof item.beforeWrite==='boolean'?{beforeWrite:item.beforeWrite}:{}),...(source?{source}:{})}];
  });
}
// 操作结果不保存模型参数、供应商原始回执或错误堆栈。
export function operationsOf(value:unknown):ConversationOperationRecord[]{
  if(!Array.isArray(value))return [];
  return value.slice(-CONVERSATION_LIMITS.operations).flatMap(item=>record(item)&&publicId(item.id)&&typeof item.type==='string'&&/^[a-z][a-z_]{0,79}$/.test(item.type)&&typeof item.ok==='boolean'?[{id:item.id,type:item.type,ok:item.ok,...(typeof item.calendarChanged==='boolean'?{calendarChanged:item.calendarChanged}:{})}]:[]);
}
// 讨论视图仅使用结构化查询与实际活动对象，不从历史正文猜日期。
export function discussionOf(turns:{queries?:ConversationQueryRecord[];activeEventIds?:string[];facts:{id:string;start:string}[]}[],previous?:ConversationDiscussion):ConversationDiscussion|undefined{
  let output:ConversationDiscussion|undefined=previous;
  for(const turn of turns){
    for(const item of turn.queries||[])if(item.purpose==='answer')output={range:'date' in item.query?{startDate:item.query.date,endDate:item.query.date}:item.query.range,activeEventIds:[...item.eventIds],historical:true,queryOk:item.ok,complete:item.complete,readAt:item.readAt,...(item.source?{source:item.source}:{})};
    if(turn.activeEventIds?.length){
      const dates=turn.facts.filter(f=>turn.activeEventIds!.includes(f.id)).map(f=>f.start.slice(0,10)).filter(date).sort();
      output={...output,...(!output?.range&&dates.length?{range:{startDate:dates[0],endDate:dates.at(-1)!}}:{}),activeEventIds:[...turn.activeEventIds],historical:true};
    }
  }
  return output;
}

// 磁盘中的讨论摘要同样不能携带任意扩展或执行授权。
export function discussionRecord(value:unknown):ConversationDiscussion|undefined{
  if(!record(value)||!Array.isArray(value.activeEventIds)||value.activeEventIds.length>50||value.activeEventIds.some((id:unknown)=>!publicId(id)))return;
  const range=queryOf({range:value.range});
  return {...(range&&'range' in range?{range:range.range}:{}),activeEventIds:[...value.activeEventIds],historical:true,...(typeof value.queryOk==='boolean'?{queryOk:value.queryOk}:{}),...(typeof value.complete==='boolean'?{complete:value.queryOk===true&&value.complete}:{}),...(instant(value.readAt)?{readAt:value.readAt}:{}),...(typeof value.source==='string'&&/^[\w .:-]{1,100}$/.test(value.source)&&!value.source.includes('://')?{source:value.source}:{})};
}

// 草案历史只保留可供业务讨论的字段，不能携带执行目标或凭据。
export function expiredOf(value:unknown):ExpiredConfirmation[]{
  if(!Array.isArray(value))return [];
  return value.slice(-CONVERSATION_LIMITS.expiredConfirmations).flatMap(item=>{
    if(!record(item)||!['delete','conflict','schedule','image','clarification'].includes(item.kind)||!instant(item.expiredAt)||!Array.isArray(item.items))return [];
    const items=item.items.slice(0,25).flatMap((draft:unknown)=>{
      if(!record(draft))return [];const output:Record<string,unknown>={};
      for(const key of ['title','date','startTime','endTime','endDate','location','notes'])if(typeof draft[key]==='string'&&draft[key].length<=2000)output[key]=draft[key];
      if(typeof draft.reminderAtStart==='boolean')output.reminderAtStart=draft.reminderAtStart;
      if(Number.isSafeInteger(draft.reminderMinutes)&&draft.reminderMinutes>=0)output.reminderMinutes=draft.reminderMinutes;
      if(Array.isArray(draft.reminderMinutes)&&draft.reminderMinutes.length<=3&&draft.reminderMinutes.every((n:unknown)=>Number.isSafeInteger(n)&&Number(n)>=0))output.reminderMinutes=[...draft.reminderMinutes];
      return Object.keys(output).length?[output]:[];
    });
    return [{kind:item.kind,expiredAt:item.expiredAt,items}];
  });
}
