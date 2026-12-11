// 外部连接器修改合同：只改已支持的日程字段，保留当前用时和未改信息，拒绝整系列隐式操作。
import {ConnectorError} from './contracts.mjs';
import {connectorClock,localTime} from './events.mjs';
import {instant,eventTimes} from '../../calendar-connectors/time.mjs';

const FIELDS=new Set(['title','date','startTime','endDate','endTime','location','notes','busy','reminderMinutes','reminderAtStart']);
// 字段补丁与身份和来源分离，不接受用户直接改循环规则、参会人或资源地址。
export function mutationPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      !Object.keys(patch).length || Object.keys(patch).some(key => !FIELDS.has(key))) {
    throw new ConnectorError('UNSUPPORTED_PATCH', '只能修改标题、时间、地点、备注、忙闲和提醒。整系列及参会人需要单独处理。');
  }
  for (const key of ['title', 'location', 'notes']) {
    const value = patch[key];
    if (value !== undefined && (typeof value !== 'string' || value.length > 40960 || key === 'title' && !value.trim())) {
      throw new ConnectorError('INVALID_EVENT', '修改字段格式无效。');
    }
  }
  for (const key of ['date', 'endDate']) {
    if (patch[key] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(patch[key])) {
      throw new ConnectorError('INVALID_EVENT', '修改日期无效。');
    }
  }
  for (const key of ['busy', 'reminderAtStart']) {
    if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
      throw new ConnectorError('INVALID_EVENT', '忙闲或提醒设置无效。');
    }
  }
  const normalized = structuredClone(patch);
  for (const key of ['startTime', 'endTime']) {
    if (normalized[key] !== undefined) normalized[key] = connectorClock(normalized[key]);
  }
  return normalized;
}
// 标量 0 清空提醒。其余情况只修改用户给出的类型，另一种沿用当前日程的设置。
export function reminderValues(patch,current){
 const saved=current.reminderMinutes||[];
 let values=patch.reminderMinutes===0?[]:patch.reminderMinutes===undefined?[...saved]
  :Array.isArray(patch.reminderMinutes)?[...patch.reminderMinutes]:[patch.reminderMinutes];
 if(values.some(value=>!Number.isSafeInteger(value)||value<0||value>525600))throw new ConnectorError('INVALID_EVENT','提醒提前量无效。');
 if(patch.reminderAtStart===true||patch.reminderAtStart===undefined&&patch.reminderMinutes!==0&&saved.includes(0))values.push(0);
 if(patch.reminderAtStart===false)values=values.filter(value=>value!==0);
 return [...new Set(values)];
}
// 当前完整来源支持省略字段的继承；只改开始或日期时同步平移结束时间。
export function applyPatch(current,patch,timezone){patch=mutationPatch(patch);const result=structuredClone(current),start=localTime(current.start,timezone),end=current.end===undefined?undefined:localTime(current.end,timezone),timeChanged=['date','startTime','endDate','endTime'].some(k=>patch[k]!==undefined);for(const k of ['title','location','notes','busy'])if(patch[k]!==undefined)result[k]=patch[k];if(timeChanged){if(!end)throw new ConnectorError('INVALID_EVENT','原日程缺少结束时间，请先补充完整起止。');const allDay=current.allDay===true||/^\d{4}-\d{2}-\d{2}$/.test(start);if(allDay){if(patch.startTime!==undefined||patch.endTime!==undefined)throw new ConnectorError('UNSUPPORTED_ALL_DAY_CONVERSION','全天日程不能在普通改时中隐式转成定时事件。');const delta=patch.date?Date.parse(patch.date)-Date.parse(start):0;result.start=patch.date||start;result.end=patch.endDate||new Date(Date.parse(end)+delta).toISOString().slice(0,10);result.allDay=true;}else{result.start=(patch.date||start.slice(0,10))+' '+(patch.startTime||start.slice(11));const startDelta=instant(result.start,timezone)-instant(current.start,timezone);if(patch.endTime!==undefined||patch.endDate!==undefined){const oldEndDate=end.slice(0,10),dayDelta=patch.date?Date.parse(patch.date)-Date.parse(start.slice(0,10)):0;const newEndDate=patch.endDate||new Date(Date.parse(oldEndDate)+dayDelta).toISOString().slice(0,10);result.end=newEndDate+' '+(patch.endTime||end.slice(11));}else result.end=new Date(instant(current.end,timezone)+startDelta).toISOString();}eventTimes({...result,timezone});}
 if(patch.reminderMinutes!==undefined||patch.reminderAtStart!==undefined)result.reminderMinutes=reminderValues(patch,current);result.timezone=timezone;return {event:result,patch,timeChanged};}
// 写前重新读取时检查用户刚看到的字段，不能用旧备注或起止覆盖对方后改的内容。
export function assertSnapshot(expected,current,timezone){if(!expected)return;const project=e=>({title:e.title,start:localTime(e.start,timezone),...(e.end?{end:localTime(e.end,timezone)}:{}),location:e.location||'',notes:e.notes||'',busy:e.busy!==false});if(JSON.stringify(project(expected))!==JSON.stringify(project(current)))throw new ConnectorError('VERSION_CONFLICT','这项日程已在其他地方变化，请重新查询后再修改。');}
// 微软与飞书不能在此合同中把单次操作升级为整系列。
export function noSeriesPatch(patch){if(patch&&typeof patch==='object'&&['recurrence','seriesId','seriesMasterId','scope','attendees'].some(k=>k in patch))throw new ConnectorError('UNSUPPORTED_RECURRENCE','这次只处理指定日程或实例，不能隐式修改整个系列或参会人。');}
