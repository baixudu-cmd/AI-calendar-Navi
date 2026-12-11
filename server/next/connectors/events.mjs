// 旧 CalendarAdapter 与现有外部连接器之间只转换业务字段，保留时区、全天和提醒含义。
import {instant,zonedParts} from '../../calendar-connectors/time.mjs';
import {participantFacts} from './participant-facts.mjs';
import {ConnectorError,requireEvent} from './contracts.mjs';

// 将真实绝对时间或本地日历时间统一成用户日历的墙上时间。
export function localTime(value,timezone){if(typeof value!=='string')throw new ConnectorError('INVALID_RESPONSE','日程缺少开始或结束时间。');if(/^\d{4}-\d{2}-\d{2}$/.test(value)){instant(value,timezone);return value;}const p=zonedParts(instant(value,timezone),timezone),pad=v=>String(v).padStart(2,'0');return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}${p.second?':'+pad(p.second):''}`;}
// 供应商返回什么就保留什么，不为缺失结束时间猜测一小时。
export function legacyEvent(event,timezone,id){requireEvent(event);const start=localTime(event.start,timezone),end=event.end===undefined?undefined:localTime(event.end,timezone);if(end!==undefined&&instant(end,timezone)<=instant(start,timezone))throw new ConnectorError('INVALID_RESPONSE','日程的结束时间无效。');const roster=participantFacts(event);return {id,title:event.title,start,...(roster?{participantFacts:roster}:{}),...(['meeting','appointment','personal'].includes(event.eventKind)?{eventKind:event.eventKind}:{}),...(end===undefined?{}:{end}),...(typeof event.location==='string'?{location:event.location}:{}),...(typeof event.notes==='string'?{notes:event.notes}:{}),...(typeof event.busy==='boolean'?{busy:event.busy}:{}),...(event.recurrence?{recurrence:typeof event.recurrence==='string'?event.recurrence:event.recurrence.rule}:{}),...(event.reminderMinutes!==undefined?{reminderMinutes:structuredClone(event.reminderMinutes)}:{})};}
// 旧结构化重复合同映射为标准日历规则；未识别字段明确拒绝，不擅自删掉条件。
function recurrenceValue(value){if(value===undefined)return undefined;if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['frequency','interval','count','byWeekday'].includes(k))||!['daily','weekly'].includes(value.frequency))throw new ConnectorError('UNSUPPORTED_RECURRENCE','此重复规则需要原日历业务处理。');if(value.interval!==undefined&&(!Number.isSafeInteger(value.interval)||value.interval<1)||value.count!==undefined&&(!Number.isSafeInteger(value.count)||value.count<1))throw new ConnectorError('UNSUPPORTED_RECURRENCE','重复间隔或次数无效。');const parts=[`FREQ=${value.frequency.toUpperCase()}`];if(value.interval)parts.push('INTERVAL='+value.interval);if(value.count)parts.push('COUNT='+value.count);if(value.frequency==='weekly'){if(!Array.isArray(value.byWeekday)||!value.byWeekday.length||value.byWeekday.some(v=>!['MO','TU','WE','TH','FR','SA','SU'].includes(v)))throw new ConnectorError('UNSUPPORTED_RECURRENCE','每周重复需要明确星期。');parts.push('BYDAY='+value.byWeekday.join(','));}return {rule:parts.join(';')};}
// 工具可以返回带零秒的时间。分钟精度的连接器只接受无损转换，不截断有效秒数。
export function connectorClock(value) {
  const match = typeof value === 'string' && /^((?:[01]\d|2[0-3]):[0-5]\d)(?::00)?$/.exec(value);
  if (!match) throw new ConnectorError('INVALID_EVENT','请把时间写到分钟，例如 14:30。');
  return match[1];
}

// 创建沿用旧一小时默认，保留用户给出的结束日期、用时与提前提醒。
export function connectorDraft(draft,timezone) {
  if (!draft || typeof draft !== 'object' || typeof draft.title !== 'string' || !draft.title.trim() ||
      !/^\d{4}-\d{2}-\d{2}$/.test(draft.date || '') || !draft.startTime) {
    throw new ConnectorError('INVALID_EVENT','创建日程需要事项、日期和开始时刻。');
  }
  const start = draft.date + ' ' + connectorClock(draft.startTime), startMs = instant(start,timezone);
  let end;
  if (draft.endTime !== undefined) {
    if (draft.endDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(draft.endDate))
      throw new ConnectorError('INVALID_EVENT','结束日期无效。');
    end = (draft.endDate || draft.date) + ' ' + connectorClock(draft.endTime);
  } else end = new Date(startMs + 3600000).toISOString();
  if (instant(end,timezone) <= startMs) throw new ConnectorError('INVALID_EVENT','结束时刻必须晚于开始。');
 // 日程工具用标量 0 关闭提醒；提供商数组中的 0 才代表到点。
 const reminders=draft.reminderMinutes===undefined||draft.reminderMinutes===0?[]:Array.isArray(draft.reminderMinutes)?[...draft.reminderMinutes]:[draft.reminderMinutes];
 if(reminders.some(v=>!Number.isSafeInteger(v)||v<0||v>525600))throw new ConnectorError('INVALID_EVENT','提醒提前量无效。');if(draft.reminderAtStart===true)reminders.push(0);const recurrence=recurrenceValue(draft.recurrence);return {title:draft.title,start,end,timezone,allDay:false,notes:typeof draft.notes==='string'?draft.notes:'',location:typeof draft.location==='string'?draft.location:'',reminderMinutes:[...new Set(reminders)],...(typeof draft.busy==='boolean'?{busy:draft.busy}:{}),...(recurrence?{recurrence}:{})};}
// 旧查询结束日期包含当天，外部连接器统一采用次日零点的排他结束。
export function exclusiveDate(date){return new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10);}
