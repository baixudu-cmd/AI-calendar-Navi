// 读取和导出 iCalendar，供公共订阅、CalDAV 和文件交换共同使用。
import { randomUUID } from 'node:crypto';
import { CalendarError } from './http.mjs';
import { eventTimes, instant, zonedParts } from './time.mjs';

// 还原 iCalendar 文本值中的转义字符。
function unescapeText(value) { return value.replace(/\\([nN,;\\])/g, (_, v) => /n/i.test(v) ? '\n' : v); }
// 转义文本值，防止换行被解释成新属性。
function escapeText(value) { return String(value || '').replace(/\\/g,'\\\\').replace(/\r\n|\r|\n/g,'\\n').replace(/;/g,'\\;').replace(/,/g,'\\,'); }
// 将单行按 UTF-8 字节数折行，保留整个 Unicode 字符。
function fold(line) { const lines = []; let current = ''; for (const ch of line) { if (Buffer.byteLength(current + ch) > 75) { lines.push(current); current = ' '; } current += ch; } lines.push(current); return lines.join('\r\n'); }
// 解析带参数的属性行，兼容带引号的 TZID。
function property(line) { let quote = false, colon = -1; for (let i = 0; i < line.length; i++) { if (line[i] === '"') quote = !quote; if (line[i] === ':' && !quote) { colon = i; break; } } if (colon < 0) throw new CalendarError('ICS 文件包含无效属性。', 'INVALID_ICS'); const [name,...parts] = line.slice(0,colon).split(';'); const params = {}; for (const part of parts) { const [key,...rest] = part.split('='); params[key.toUpperCase()] = rest.join('=').replace(/^"|"$/g,''); } return { name: name.toUpperCase(), params, value: line.slice(colon+1) }; }
// 转换 RFC 5545 日期；未知自定义时区会明确报错。
function dateValue(prop, timezone) { const value = prop.value; if (/^\d{8}$/.test(value)) return { value: `${value.slice(0,4)}-${value.slice(4,6)}-${value.slice(6,8)}`, allDay: true, timezone: prop.params.TZID || timezone }; const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/); if (!m) throw new CalendarError('ICS 日期格式暂不支持。', 'INVALID_ICS'); const tz = m[7] ? 'UTC' : prop.params.TZID || timezone; const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] || ''}`; return { value: new Date(instant(iso,tz)).toISOString(), allDay: false, timezone: tz }; }
// 读取持续时间，兼容多天和分钟级日程。
function duration(value) { const m = value.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/); if (!m) throw new CalendarError('ICS 持续时间格式暂不支持。', 'INVALID_ICS'); return (m[1] === '-' ? -1 : 1) * ((+m[2]||0)*604800+(+m[3]||0)*86400+(+m[4]||0)*3600+(+m[5]||0)*60+(+m[6]||0))*1000; }
// 按日历日期移动全天事件，保留排他结束日期。
function addDays(value, days) { return new Date(Date.parse(`${value}T00:00:00Z`)+days*86400000).toISOString().slice(0,10); }
// 读取一个 VEVENT，保留重复规则与原始文本供调用方审阅。
function parseEvent(lines, timezone) {
  let alarmDepth=0;const alarms=[];const props=[];for(const line of lines){const p=property(line);if(p.name==='BEGIN'&&p.value==='VALARM'){alarmDepth++;continue;}if(p.name==='END'&&p.value==='VALARM'){alarmDepth--;continue;}if(alarmDepth){if(p.name==='TRIGGER')alarms.push(p);}else props.push(p);}const get = name => props.find(p => p.name === name), startProp = get('DTSTART');
  if (!startProp) throw new CalendarError('ICS 日程缺少开始时间。', 'INVALID_ICS');
  const start = dateValue(startProp, timezone), endProp = get('DTEND'), durationProp = get('DURATION');
  let end = endProp ? dateValue(endProp, timezone).value : start.allDay ? addDays(start.value,1) : new Date(instant(start.value,start.timezone) + (durationProp ? duration(durationProp.value) : 0)).toISOString();
  if (start.allDay && durationProp && !endProp) end = addDays(start.value,duration(durationProp.value)/86400000);
  const event = { id: unescapeText(get('UID')?.value || randomUUID()), title: unescapeText(get('SUMMARY')?.value || '未命名日程'), start: start.value, end, allDay: start.allDay, busy: get('TRANSP')?.value.trim().toUpperCase() !== 'TRANSPARENT', timezone: start.timezone, location: unescapeText(get('LOCATION')?.value || ''), notes: unescapeText(get('DESCRIPTION')?.value || '') };
  if (get('STATUS')?.value === 'CANCELLED') event.cancelled = true;
  const minutes = alarms.filter(p => !p.params.VALUE && (!p.params.RELATED||p.params.RELATED==='START')).map(p => -duration(p.value)/60000).filter(n => n >= 0); if (minutes.length) event.reminderMinutes = [...new Set(minutes)];
  if (get('RRULE') || get('RDATE') || get('EXDATE')) event.recurrence = { rule: get('RRULE')?.value || '', rDates: props.filter(p => p.name === 'RDATE').flatMap(p => p.value.split(',').map(value => dateValue({...p,value},timezone).value)), exDates: props.filter(p => p.name === 'EXDATE').flatMap(p => p.value.split(',').map(value => dateValue({...p,value},timezone).value)) };
  if (get('RECURRENCE-ID')) event.recurrenceId = dateValue(get('RECURRENCE-ID'), timezone).value;
  return event;
}

// 展开常见重复规则；不支持的条件明确拒绝，避免漏掉真实忙碌时间。
function expand(event, range) {
  const recurrence = event.recurrence; if (!recurrence || !range) return [event];
  const fields = Object.fromEntries(recurrence.rule.toUpperCase().split(';').filter(Boolean).map(p => p.split('='))), allowed = ['FREQ','INTERVAL','COUNT','UNTIL','BYDAY','BYMONTHDAY','BYMONTH','WKST'];
  if (Object.keys(fields).some(k => !allowed.includes(k)) || (fields.FREQ && !['DAILY','WEEKLY','MONTHLY','YEARLY'].includes(fields.FREQ)) || (fields.BYDAY && fields.BYDAY.split(',').some(v => !/^(?:[+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/.test(v)))) throw new CalendarError('这份日历使用了暂不支持的重复条件，无法安全计算忙闲。', 'UNSUPPORTED_RECURRENCE');
  const tz = event.timezone || 'UTC', start = instant(event.start,tz), stop = instant(range.endDate,tz), from = instant(range.startDate,tz), length = instant(event.end,tz) - start;
  if (stop <= from || stop - from > 366*86400000) throw new CalendarError('重复日程查询范围需要在一年以内。', 'INVALID_RANGE');
  if(fields.BYDAY&&/\d/.test(fields.BYDAY)&&(!['MONTHLY','YEARLY'].includes(fields.FREQ)||fields.FREQ==='YEARLY'&&!fields.BYMONTH))throw new CalendarError('这份日历使用了暂不支持的星期序号组合。','UNSUPPORTED_RECURRENCE');
  if(fields.WKST&&!['MO','TU','WE','TH','FR','SA','SU'].includes(fields.WKST)||fields.BYMONTH&&fields.BYMONTH.split(',').some(v=>!/^\d+$/.test(v)||+v<1||+v>12)||fields.BYMONTHDAY&&fields.BYMONTHDAY.split(',').some(v=>!/^[-+]?\d+$/.test(v)||+v===0||Math.abs(+v)>31))throw new CalendarError('ICS 重复条件无效。','INVALID_ICS');
  const dayLength=event.allDay?(Date.parse(`${event.end}T00:00:00Z`)-Date.parse(`${event.start}T00:00:00Z`))/86400000:0;
  const startWall = event.allDay ? event.start : (()=>{const p=zonedParts(start,tz);return `${p.year}-${String(p.month).padStart(2,'0')}-${String(p.day).padStart(2,'0')}`;})();
  const wallBase = Date.parse(`${startWall}T00:00:00Z`), base = new Date(wallBase), bp = zonedParts(start,tz), interval = Number(fields.INTERVAL || 1), count = Number(fields.COUNT || Infinity), days = ['SU','MO','TU','WE','TH','FR','SA'];
  if (!Number.isInteger(interval) || interval < 1 || !(count > 0) || fields.COUNT&&!Number.isInteger(count)) throw new CalendarError('ICS 重复次数或间隔无效。', 'INVALID_ICS');
  const until = fields.UNTIL ? dateValue({value:fields.UNTIL,params:{}},tz).value : null, untilTime = until ? instant(until,tz) + (/^\d{8}$/.test(fields.UNTIL) ? 86399999 : 0) : Infinity;
  const starts = new Set([event.start,...recurrence.rDates]); let matched = 0;
  if (fields.FREQ) for (let index = 0; index < 73050; index++) {
    const d = new Date(wallBase + index*86400000); if (d.getTime() > stop + 86400000) break;
    const monthDelta = (d.getUTCFullYear()-base.getUTCFullYear())*12 + d.getUTCMonth()-base.getUTCMonth(), yearDelta=d.getUTCFullYear()-base.getUTCFullYear();
    let accept = fields.FREQ === 'DAILY' ? index%interval===0 : fields.FREQ === 'WEEKLY' ? Math.floor((index + (base.getUTCDay() - days.indexOf(fields.WKST||'MO') + 7)%7)/7)%interval===0 : fields.FREQ === 'MONTHLY' ? monthDelta%interval===0 : yearDelta%interval===0;
    if (fields.BYMONTH) accept &&= fields.BYMONTH.split(',').map(Number).includes(d.getUTCMonth()+1);
    else if (fields.FREQ === 'YEARLY' && !fields.BYDAY && !fields.BYMONTHDAY) accept &&= d.getUTCMonth() === base.getUTCMonth();
    if (fields.BYMONTHDAY) { const last = new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate(); accept &&= fields.BYMONTHDAY.split(',').map(Number).some(v => (v<0?last+v+1:v)===d.getUTCDate()); }
    else if (['MONTHLY','YEARLY'].includes(fields.FREQ) && !fields.BYDAY) accept &&= d.getUTCDate() === base.getUTCDate();
    if (fields.BYDAY) accept &&= fields.BYDAY.split(',').some(v=>{const day=v.slice(-2),ordinal=Number(v.slice(0,-2)||0),last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate();return days[d.getUTCDay()]===day && (!ordinal || ordinal>0 && Math.ceil(d.getUTCDate()/7)===ordinal || ordinal<0 && -Math.ceil((last-d.getUTCDate()+1)/7)===ordinal);});
    else if (fields.FREQ==='WEEKLY') accept &&= d.getUTCDay()===base.getUTCDay();
    if (!accept) continue;
    const date = d.toISOString().slice(0,10), candidate = event.allDay ? date : new Date(instant(`${date} ${String(bp.hour).padStart(2,'0')}:${String(bp.minute).padStart(2,'0')}:${String(bp.second).padStart(2,'0')}`,tz)).toISOString();
    if (instant(candidate,tz)>untilTime || ++matched>count) break; starts.add(candidate);
  }
  const exclusions = new Set(recurrence.exDates.map(v=>instant(v,tz)));
  return [...starts].map(value=>({value,time:instant(value,tz)})).filter(({time})=>time<stop&&time+length>from&&!exclusions.has(time)).map(({value,time})=>({...event,id:`${event.id}#${value}`,seriesId:event.id,start:value,end:event.allDay?addDays(value,dayLength):new Date(time+length).toISOString(),recurrence:undefined}));
}

// 读取 ICS；重复日程在提供范围时展开，未提供范围时保留规则且不假装展开。
export function parseICalendar(text, { range, timezone = 'UTC' } = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text)>2*1024*1024) throw new CalendarError('ICS 文件为空或超过 2 MB。', 'INVALID_ICS');
  const lines = text.replace(/^\uFEFF/,'').replace(/\r\n[ \t]|\n[ \t]/g,'').split(/\r?\n/).filter(Boolean);
  if (!lines.includes('BEGIN:VCALENDAR') || !lines.includes('END:VCALENDAR')) throw new CalendarError('文件不是有效的 ICS 日历。', 'INVALID_ICS');
  const events=[]; let current=null;
  for (const line of lines) { if (line==='BEGIN:VEVENT') { if(current)throw new CalendarError('ICS 日程层级无效。'); current=[]; } else if(line==='END:VEVENT') { if(!current)throw new CalendarError('ICS 日程层级无效。');events.push(parseEvent(current,timezone));current=null; } else if(current) current.push(line); }
  if (current) throw new CalendarError('ICS 日程没有结束。', 'INVALID_ICS');
  const queryRange=range?{startDate:new Date(instant(range.startDate,timezone)).toISOString(),endDate:new Date(instant(range.endDate,timezone)).toISOString()}:undefined;
  const overrides = new Map(events.filter(e=>e.recurrenceId).map(e=>[`${e.id}|${instant(e.recurrenceId,e.timezone)}`,e])), result=[];
  for (const event of events.filter(e=>!e.recurrenceId)) for (const item of expand(event,queryRange)) { const replacement=overrides.get(`${event.id}|${instant(item.start,event.timezone)}`); const selected=replacement?{...replacement,id:`${replacement.id}#${replacement.recurrenceId}`,seriesId:event.id}:item;if(!selected.cancelled)result.push(selected); }
  for(const event of events.filter(e=>e.recurrenceId&&!e.cancelled)) {const id=`${event.id}#${event.recurrenceId}`;if(!result.some(row=>row.id===id))result.push({...event,id,seriesId:event.id});}
  if (range) { const begin=instant(range.startDate,timezone),end=instant(range.endDate,timezone); return result.filter(e=>instant(e.start,e.timezone)<end&&instant(e.end,e.timezone)>begin); }
  return result.filter(e=>!e.cancelled);
}

// 导出 ICS；全天结束日期采用 RFC 要求的排他上界。
export function exportICalendar(events) {
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Navi//Calendar Exchange//ZH','CALSCALE:GREGORIAN'];
  for (const event of events) { const times=eventTimes(event), stamp=value=>new Date(value).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
    lines.push('BEGIN:VEVENT',`UID:${escapeText(event.seriesId||event.id||randomUUID())}`,`DTSTAMP:${stamp(Date.now())}`,`SUMMARY:${escapeText(event.title||'未命名日程')}`);
    if(event.allDay) { if(!/^\d{4}-\d{2}-\d{2}$/.test(event.start)||!/^\d{4}-\d{2}-\d{2}$/.test(event.end))throw new CalendarError('全天日程需要起止日期。');lines.push(`DTSTART;VALUE=DATE:${event.start.replace(/-/g,'')}`,`DTEND;VALUE=DATE:${event.end.replace(/-/g,'')}`); }
    else if(event.recurrence){const wall=value=>{const p=zonedParts(value,times.timezone);return`${p.year}${String(p.month).padStart(2,'0')}${String(p.day).padStart(2,'0')}T${String(p.hour).padStart(2,'0')}${String(p.minute).padStart(2,'0')}${String(p.second).padStart(2,'0')}`;};lines.push(`DTSTART;TZID=${times.timezone}:${wall(times.start)}`,`DTEND;TZID=${times.timezone}:${wall(times.end)}`);}
    else lines.push(`DTSTART:${stamp(times.start)}`,`DTEND:${stamp(times.end)}`);
    lines.push(event.busy===false?'TRANSP:TRANSPARENT':'TRANSP:OPAQUE');
    if(event.location)lines.push(`LOCATION:${escapeText(event.location)}`);if(event.notes)lines.push(`DESCRIPTION:${escapeText(event.notes)}`);
    if(event.recurrence?.rule){if(/[\r\n]/.test(event.recurrence.rule))throw new CalendarError('重复规则不能包含换行。','INVALID_ICS');lines.push(`RRULE:${event.recurrence.rule}`);}
    for(const [key,values]of Object.entries({RDATE:event.recurrence?.rDates,EXDATE:event.recurrence?.exDates}))if(values?.length)lines.push(`${key}${event.allDay?';VALUE=DATE':''}:${values.map(v=>event.allDay?v.replace(/-/g,''):stamp(instant(v,times.timezone))).join(',')}`);
    for(const minutes of event.reminderMinutes||[]) { if(!Number.isInteger(minutes)||minutes<0||minutes>525600)throw new CalendarError('提醒分钟数无效。');lines.push('BEGIN:VALARM','ACTION:DISPLAY',`DESCRIPTION:${escapeText(event.title)}`,`TRIGGER:-PT${minutes}M`,'END:VALARM'); }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');return lines.map(fold).join('\r\n')+'\r\n';
}
