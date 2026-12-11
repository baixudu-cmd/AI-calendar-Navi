// 原生镜像的完整事项合同只供同步器使用，普通模型CRUD不获得母项或系列写权限。
import {createHash} from 'node:crypto';
import {instant,eventTimes} from '../../calendar-connectors/time.mjs';
import {ConnectorError} from './contracts.mjs';

// 来源编号只作为已绑定日历中的资源身份，不允许控制字符或空编号。
export function syncId(value){if(typeof value!=='string'||!value||value.length>4096||/[\x00-\x1f\x7f]/.test(value))throw new ConnectorError('INVALID_RESPONSE','同步事项缺少有效来源编号。');return value;}
// 实例标识使用原始发生时间，全天日期始终按日期值保留。
export function recurrenceKey(value,master){if(master.allDay){if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)throw new ConnectorError('INVALID_EVENT','全天重复事项的原始日期无效。');return value;}return new Date(instant(value,master.timezone||'UTC')).toISOString();}
// 规则字段按固定顺序比较，不用服务器输出属性顺序制造假冲突。
export function normalizedRule(value){if(typeof value!=='string'||!value||value.length>2000||/[\r\n]/.test(value))throw new ConnectorError('UNSUPPORTED_RECURRENCE','重复规则缺失或超出支持范围。');const parts=value.replace(/^RRULE:/i,'').toUpperCase().split(';'),keys=new Set();for(const part of parts){const i=part.indexOf('=');if(i<1||i===part.length-1||keys.has(part.slice(0,i)))throw new ConnectorError('UNSUPPORTED_RECURRENCE','重复规则格式无效。');keys.add(part.slice(0,i));}if(!keys.has('FREQ')||keys.has('COUNT')&&keys.has('UNTIL'))throw new ConnectorError('UNSUPPORTED_RECURRENCE','重复规则不能同时设置次数与结束日期。');return parts.filter(v=>v!=='INTERVAL=1'&&v!=='WKST=MO').sort((a,b)=>a.startsWith('FREQ=')?-1:b.startsWith('FREQ=')?1:a.localeCompare(b)).join(';');}
// 镜像不携带参会人、通知或提供商任意私有字段。
export function syncEventFields(input,timezone='UTC'){
 if(!input||typeof input!=='object'||typeof input.title!=='string'||!input.title.trim()||input.title.length>2000)throw new ConnectorError('INVALID_EVENT','同步事项缺少有效标题。');
 const allDay=input.allDay===true||/^\d{4}-\d{2}-\d{2}$/.test(input.start||''),zone=allDay?'UTC':input.timezone||timezone;try{new Intl.DateTimeFormat('en',{timeZone:zone});}catch{throw new ConnectorError('INVALID_EVENT','同步事项的时区无效。');}
 const event={title:input.title,start:allDay?input.start:new Date(instant(input.start,zone)).toISOString(),end:allDay?input.end:new Date(instant(input.end,zone)).toISOString(),allDay,timezone:zone,notes:input.notes||'',location:input.location||'',busy:input.busy!==false};eventTimes(event);
 if(allDay&&(!/^\d{4}-\d{2}-\d{2}$/.test(event.start)||!/^\d{4}-\d{2}-\d{2}$/.test(event.end)))throw new ConnectorError('INVALID_EVENT','全天事项需保留排他的结束日期。');
 for(const key of['notes','location'])if(typeof event[key]!=='string'||event[key].length>2000)throw new ConnectorError('INVALID_EVENT','同步事项的文字字段无效。');return event;
}
// EXDATE与取消例外采用同一表示，改期仍用原始recurrenceId定位。
export function syncBundle(input,timezone='UTC'){
 const value={...syncEventFields(input,timezone)},exceptions=new Map();
 if(input.id!==undefined)value.id=syncId(input.id);
 if(input.recurrence){const recurrence=typeof input.recurrence==='string'?{rule:input.recurrence}:input.recurrence;value.recurrence={rule:normalizedRule(recurrence.rule),rDates:[...new Set((recurrence.rDates||[]).map(v=>recurrenceKey(v,value)))].sort(),exDates:[]};for(const date of recurrence.exDates||[])exceptions.set(recurrenceKey(date,value),{recurrenceId:recurrenceKey(date,value),cancelled:true});}
 if((input.exceptions?.length||0)>2000)throw new ConnectorError('RESPONSE_LIMIT','重复事项的例外过多，本轮不写入。');
 const explicit=new Set();for(const exception of input.exceptions||[]){if(!value.recurrence)throw new ConnectorError('UNSUPPORTED_RECURRENCE','单次事项不能混入系列例外。');const key=recurrenceKey(exception.recurrenceId,value);if(explicit.has(key))throw new ConnectorError('INVALID_RESPONSE','同一次原始时间包含重复例外，不能确定覆盖关系。');explicit.add(key);if(exception.cancelled===true)exceptions.set(key,{recurrenceId:key,cancelled:true});else exceptions.set(key,{recurrenceId:key,...syncEventFields({...exception,title:exception.title||value.title,allDay:exception.allDay??value.allDay,timezone:exception.timezone||value.timezone},value.timezone)});}
 if(value.recurrence)value.exceptions=[...exceptions.values()].sort((a,b)=>a.recurrenceId.localeCompare(b.recurrenceId));return value;
}
// 写前核对完整系列，资源地址和ETag不参与跨提供商业务内容比较。
export function syncFingerprint(input,timezone){const value=syncBundle(input,timezone);delete value.id;return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
// 修改和删除必须携带本轮已读完整快照；没有快照不能退为无条件覆盖。
export function assertSyncSnapshot(expected,current,timezone){if(!expected)throw new ConnectorError('SOURCE_REQUIRED','同步修改缺少已读取的完整来源。');if(syncFingerprint(expected,timezone)!==syncFingerprint(current,timezone))throw new ConnectorError('VERSION_CONFLICT','日历事项已经变化，本轮没有覆盖。');}
// 多步写入先持久记录意图，明确成功后才追加完成证据。
export async function syncProgress(input,step,state,proof={}){if(typeof input.progress==='function')await input.progress({step,state,...proof});}
// 某次原始发生时间上的默认内容用于恢复没有单独修改的实例字段。
export function inheritedOccurrence(master,recurrenceId){const start=recurrenceKey(recurrenceId,master),duration=master.allDay?Date.parse(master.end)-Date.parse(master.start):instant(master.end,master.timezone)-instant(master.start,master.timezone);return {...syncEventFields(master,master.timezone),start,end:master.allDay?new Date(Date.parse(start)+duration).toISOString().slice(0,10):new Date(instant(start,master.timezone)+duration).toISOString()};}
