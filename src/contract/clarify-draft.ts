import { ownClockEvidence } from './clock-evidence-span.js';
// 待补草案保留明确用时；补齐或移动起点时换算真实结束日期，再交给原创建合同。
import {hasStartTimeEvidence} from '../tool-contract/time-evidence.js';
import type { EventDraft } from './index.js';
import { EVENT_PROPERTIES, hasValidEventParameterShape } from './event-parameters.js';
import { calendarDayInterval, calendarEventInterval } from '../calendar/time-interval.js';

export type ClarifyEventDraft = Partial<EventDraft> & { preferredWindow?:'morning'|'afternoon'|'evening'; durationMinutes?: number;unqualifiedStartTime?:string;startTimeEvidence?:string };
// 裸钟点只保留十二小时表盘，不作为可以直接创建的开始时间。
export function validUnqualifiedStartTime(value:unknown):value is string{return typeof value==='string'&&/^(?:0[1-9]|1[0-2]):[0-5]\d$/.test(value);}
// 未定时段槽必须有本事项证据，并且只能跟随timePeriod追问。
export function unqualifiedDraftFields(value:Record<string,unknown>,missing:string[]):Pick<ClarifyEventDraft,'unqualifiedStartTime'|'startTimeEvidence'|'preferredWindow'>{
 const coarse=value.preferredWindow;if(coarse!==undefined&&!validClarifyWindow(coarse))throw Error('草案时段无效。');
 const window=validClarifyWindow(coarse)?{preferredWindow:coarse}:{};
 const evidence=value.startTimeEvidence;
 if(evidence!==undefined&&(typeof evidence!=='string'||!evidence.trim()||evidence.length>300))throw Error('草案时刻证据无效。');
 if(value.unqualifiedStartTime===undefined)return {...window,...(typeof evidence==='string'?{startTimeEvidence:evidence}:{})};
 if(!missing.includes('timePeriod')||value.startTime!==undefined||!validUnqualifiedStartTime(value.unqualifiedStartTime)||typeof evidence!=='string')throw Error('裸钟点只能用于缺少上午或下午的待补事项。');
 return {...window,unqualifiedStartTime:value.unqualifiedStartTime,startTimeEvidence:evidence};
}
// 明确用时必须是正整数，不能把无效值静默换成默认一小时。
export function validClarifyDuration(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 7 * 24 * 60; }
// 只扩草案字段，不改变普通创建事件的字段白名单。
export function clarifyDraftParameters(required: string[] = []) {
  return { type: 'object' as const, required, additionalProperties: false, properties: { ...EVENT_PROPERTIES,preferredWindow:{type:'string',enum:['morning','afternoon','evening'],description:'该草案已经明确的上午、下午或晚上；不是精确开始时刻，不放入备注。'},unqualifiedStartTime:{type:'string',pattern:'^(?:0[1-9]|1[0-2]):[0-5]\\d$',description:'仅missing timePeriod时保存该事项原始十二小时裸钟点，不是创建开始时间；必须提供对应startTimeEvidence。'}, durationMinutes: { type: 'integer', minimum: 1, maximum: 10080, description: '用户明确给出的用时；缺开始时刻时保留，补齐后由服务换算结束时间。' } } };
}
// 组合创建中的未完成草案允许明确用时，其余字段沿用原事件白名单。
export function hasValidClarifyParameterShape(value: Record<string, unknown>,missing:string[]=[]): boolean {
  const { durationMinutes,unqualifiedStartTime,preferredWindow, ...fields } = value;
  return (preferredWindow===undefined||validClarifyWindow(preferredWindow))&&(unqualifiedStartTime===undefined||missing.includes('timePeriod')&&validUnqualifiedStartTime(unqualifiedStartTime)&&value.startTime===undefined&&typeof value.startTimeEvidence==='string'&&!!value.startTimeEvidence.trim()&&value.startTimeEvidence.length<=300)&&(durationMinutes === undefined || validClarifyDuration(durationMinutes)) && hasValidEventParameterShape(fields);
}
// 起止都明确时才能计算实际时长，不调用默认一小时的补缺逻辑。
function actualDuration(value: Record<string, unknown>): number | undefined {
  if (typeof value.date !== 'string' || typeof value.startTime !== 'string' || typeof value.endTime !== 'string') return;
  const interval = calendarEventInterval({ start: `${value.date} ${value.startTime}`, end: `${value.endDate || value.date} ${value.endTime}` });
  return interval ? interval.endMinute - interval.startMinute : undefined;
}
// 已知日期与开始时刻必须有效；无日期或无时刻时只保存草案，不推测缺项。
function startMinute(value: Record<string, unknown>): number | undefined {
  if (value.date === undefined || value.startTime === undefined) return;
  if (typeof value.date !== 'string' || !calendarDayInterval(value.date) || typeof value.startTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value.startTime)) throw Error('草案的日期或开始时间无效。');
  return calendarEventInterval({ start: `${value.date} ${value.startTime}` })!.startMinute;
}
// 明确的新结束优先，其次是明确的新用时；只移动起点时沿用原完整区间的实际用时。
export function resolveClarifyDraft(previous: ClarifyEventDraft, supplied: Record<string, unknown>): ClarifyEventDraft & Record<string, any> {
  if (previous.durationMinutes !== undefined && !validClarifyDuration(previous.durationMinutes) || supplied.durationMinutes !== undefined && !validClarifyDuration(supplied.durationMinutes)) throw Error('请提供1至10080分钟之间的明确用时。');
  if(previous.preferredWindow!==undefined&&!validClarifyWindow(previous.preferredWindow)||supplied.preferredWindow!==undefined&&!validClarifyWindow(supplied.preferredWindow))throw Error('草案时段无效。');
  const result: Record<string, any> = { ...previous, ...supplied };
  if(Object.hasOwn(supplied,'startTime'))delete result.unqualifiedStartTime;
  const explicitEnd = Object.hasOwn(supplied, 'endTime') || Object.hasOwn(supplied, 'endDate');
  const explicitDuration = Object.hasOwn(supplied, 'durationMinutes');
  const moved = Object.hasOwn(supplied, 'startTime') || Object.hasOwn(supplied, 'date');
  const duration = explicitDuration ? result.durationMinutes : actualDuration(previous) ?? previous.durationMinutes;
  const start = startMinute(result);
  if (!explicitEnd && duration !== undefined && (explicitDuration || moved || result.endTime === undefined)) {
    if (start !== undefined) {
      const end = new Date((start + duration) * 60000).toISOString();
      result.endDate = end.slice(0, 10); result.endTime = end.slice(11, 19).replace(/:00$/, '');
      if(result.durationMinutes!==undefined){if(validClarifyDuration(duration))result.durationMinutes=duration;else delete result.durationMinutes;}
    } else if (explicitDuration) { delete result.endTime; delete result.endDate; }
  }
  const actual = actualDuration(result);
  if (start !== undefined && result.endTime !== undefined && actual === undefined) throw Error('结束时间需要晚于开始时间，跨日安排请说明结束日期。');
  if (actual !== undefined && result.durationMinutes !== undefined){if(validClarifyDuration(actual))result.durationMinutes=actual;else delete result.durationMinutes;}
  return result;
}
// 创建接口仍只接收原事件参数，用时已转成起止后不向提供商新增字段。
export function creationFields(draft: ClarifyEventDraft & Record<string, any>): Record<string, any> { const { durationMinutes: _duration,unqualifiedStartTime:_unqualified,preferredWindow:_window, ...event } = draft; return event; }

// 草案仅允许三个已支持的粗时段，不能携带自由规则。
export function validClarifyWindow(value:unknown):value is NonNullable<ClarifyEventDraft['preferredWindow']>{return value==='morning'||value==='afternoon'||value==='evening';}
// 同一草案补钟点只借用已保存时段，本轮必须提供独立起点或一组直接相连的起止。
export function draftPeriodEvidence(window: NonNullable<ClarifyEventDraft["preferredWindow"]>, draft: ClarifyEventDraft, text: string): string {
    const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, '');
    const raw = normalize(text), pattern = /(?:周|星期|礼拜)[一二三四五六日天]|((?:\d{1,2}|[零一二两三四五六七八九十]{1,3})(?::\d{2}|点(?:半|一刻|三刻|(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})分?)?))/g;
    const clocks = [...raw.matchAll(pattern)].filter(match => match[1]);
    if (!clocks.length || clocks.length > 2 || clocks.length === 2 && !/^(?:到|至|[-—–~～])$/.test(raw.slice(clocks[0].index + clocks[0][0].length, clocks[1].index)))
        throw Error('请明确本事项自己的完整开始时刻，不借用另一事项钟点。');
    const evidence = ownClockEvidence(draft.startTimeEvidence, text, clocks[0][1]), time = draft.startTime;
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
        throw Error('本事项需要本轮独立钟点证据。');
    const period = { morning: '上午', afternoon: '下午', evening: '晚上' }[window], hour = Number(time.slice(0, 2)), bare = String(hour > 12 ? hour - 12 : hour).padStart(2, '0') + time.slice(2);
    if (!hasStartTimeEvidence({ startTime: bare, startTimeEvidence: evidence }, text, { allowAmbiguousPeriod: true }) && !hasStartTimeEvidence({ startTime: time, startTimeEvidence: evidence }, text, { allowAmbiguousPeriod: true }))
        throw Error('本轮钟点与当前事项时刻不一致。');
    const joined = period + '\n' + evidence;
    if (!hasStartTimeEvidence({ startTime: time, startTimeEvidence: joined }, joined))
        throw Error('补充钟点与原来约定的时段不一致，请说明完整时刻。');
    return joined;
}
