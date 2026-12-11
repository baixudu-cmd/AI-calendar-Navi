// 日程目标查询：供修改和删除共用，只查询与匹配，不写日历。

import {readContextEventCandidates} from "../state/business-resolution.js";
import {hasCompleteCalendarList} from "../calendar/read-completeness.js";
import {DIALOGUE_LIMITS} from "../dialogue/budget.js";
import {calendarEventInterval} from "../calendar/time-interval.js";
import { minuteClock } from "../calendar/zoned-time.js";
import type { CalendarAdapter } from "../calendar/action-executor.js";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import type { EventQueryReference } from "../contract/index.js";
import type { ShortTermStateStore } from "../state/index.js";

export type TargetQueryClock={now?:string;timezone?:string};
export type TargetQueryCoverage={range:{startDate:string;endDate:string};complete:true;source:'explicit'|'context'|'upcoming'};

// 结构化目标先读取真实日历，已有上下文只提供回读日期，不能代替当前事实。
export async function findEventsByStructuredQuery(
  target: EventQueryReference,
  state: ShortTermStateStore,
  calendar: CalendarAdapter,
  clock:TargetQueryClock={},
): Promise<{ ok: true; events: FeishuCalendarEvent[]; similarCandidates?:FeishuCalendarEvent[];coverage:TargetQueryCoverage;emptyMessage?:string } | { ok: false; message: string }> {
  const scoped=targetQueryScope(target,state,clock);
  if(!scoped.ok)return scoped;
  const {query,coverage}=scoped;
  let result;
  try{result=await calendar.listEvents(query);}catch{return {ok:false,message:'暂时无法完整读取要查的日历范围，本次没有执行日历操作，请稍后再试。'};}
  if(!result.ok)return {ok:false,message:result.message};
  if(!hasCompleteCalendarList(result)||result.data.some(event=>!event||typeof event.id!=='string'||!event.id||typeof event.title!=='string'||!calendarEventInterval(event))||new Set(result.data.map(event=>event.id)).size!==result.data.length)return {ok:false,message:'本次没有完整读到可核对的日程，暂时不能确定目标，尚未执行日历操作。'};
  const scopedTarget={...target,...query};
  const events=selectByActualStart(result.data.filter(event=>eventMatchesStructuredQuery(event,scopedTarget)),target.timeOrder);
  const similarCandidates=!events.length&&target.title?result.data.filter(event=>eventMatchesStructuredQuery(event,{...scopedTarget,title:undefined})&&similarTitle(event.title,target.title!)):[];
  const emptyMessage=events.length?undefined:`我查了${coverage.range.startDate}至${coverage.range.endDate}的日历，在这段范围内没有找到匹配项。请补充具体日期或原名称，本次没有执行日历操作。`;
  return {ok:true,events,coverage,...(emptyMessage?{emptyMessage}:{}),...(similarCandidates.length?{similarCandidates}:{})};
}

// 没有日期证据时只搜索从业务时钟当天开始的31天，不从自然语言猜日期。
function targetQueryScope(target:EventQueryReference,state:ShortTermStateStore,clock:TargetQueryClock):{ok:true;query:{date:string}|{range:{startDate:string;endDate:string}};coverage:TargetQueryCoverage}|{ok:false;message:string}{
 if(target.date)return {ok:true,query:{date:target.date},coverage:{range:{startDate:target.date,endDate:target.date},complete:true,source:'explicit'}};
 if(target.range)return {ok:true,query:{range:target.range},coverage:{range:target.range,complete:true,source:'explicit'}};
 const snapshot=state.snapshot();
 const dates=readContextEventCandidates(snapshot,clock.now).filter(candidate=>eventMatchesStructuredQuery({id:candidate.eventId,title:candidate.title,start:candidate.date+' '+candidate.startTime,location:candidate.location},target)).map(candidate=>candidate.date).sort();
 const discussion=snapshot.conversation_context?.discussion?.range;
 let range=dates.length?{startDate:dates[0],endDate:dates[dates.length-1]}:discussion;
 if(range){
  const span=(Date.parse(range.endDate+'T00:00:00Z')-Date.parse(range.startDate+'T00:00:00Z'))/86400000+1;
  if(!Number.isInteger(span)||span<1||span>DIALOGUE_LIMITS.maxReviewDays)return {ok:false,message:'之前涉及的日期范围较长，请说明日程的具体日期，本次没有执行日历操作。'};
  return {ok:true,query:{range},coverage:{range,complete:true,source:'context'}};
 }
 try{
  const instant=clock.now?new Date(clock.now):new Date();
  if(!Number.isFinite(instant.getTime()))throw Error('无效时钟');
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:clock.timezone||'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(instant);
  const read=(type:string)=>parts.find(part=>part.type===type)?.value;
  const startDate=`${read('year')}-${read('month')}-${read('day')}`;
  const endDate=new Date(Date.parse(startDate+'T00:00:00Z')+(DIALOGUE_LIMITS.maxReviewDays-1)*86400000).toISOString().slice(0,10);
  range={startDate,endDate};return {ok:true,query:{range},coverage:{range,complete:true,source:'upcoming'}};
 }catch{return {ok:false,message:'暂时无法确认查询日期，请说明日程的具体日期，本次没有执行日历操作。'};}
}

// 同时核对日期、时间和标题，防止匹配到范围外的日程。
function eventMatchesStructuredQuery(event: FeishuCalendarEvent, target: EventQueryReference): boolean {
  const parsed = parseEventStart(event.start);
  if (target.date && parsed.date !== target.date) return false;
  if (target.range && (!parsed.date || parsed.date < target.range.startDate || parsed.date > target.range.endDate)) return false;
  if (target.startTime !== undefined) {
    // 旧草案可能保留零秒，同一分钟带实际秒数的场次仍需区分。
    const requested = minuteClock(target.startTime);
    if (!requested || !parsed.startTime || minuteClock(event.start.slice(11)) !== requested) return false;
  }
  if (target.timeWindow && !timeBelongsToWindow(parsed.startTime, target.timeWindow)) return false;
  if (target.location && (typeof event.location!=='string'||normalizeMatchText(event.location)!==normalizeMatchText(target.location))) return false;
  if (target.title && !eventTitleMatchesStructuredTarget(event.title, target.title, Boolean(target.date || target.range), Boolean(target.startTime || target.timeWindow))) return false;
  return true;
}

// 顺序只取自完整读取的实际开始时刻；并列事件全部保留，不能用数组顺序猜选。
function selectByActualStart(events:FeishuCalendarEvent[],order:EventQueryReference['timeOrder']):FeishuCalendarEvent[]{
 if(!order||!events.length)return events;
 const starts=events.map(event=>calendarEventInterval(event)!.startMinute);
 const selected=order==='earliest'?Math.min(...starts):Math.max(...starts);
 return events.filter((_,index)=>starts[index]===selected);
}

// 检查已知开始时间是否属于指定时段。
function timeBelongsToWindow(startTime: string | undefined, window: NonNullable<EventQueryReference["timeWindow"]>): boolean {
  if (!startTime) return false;
  const hour = Number(startTime.slice(0, 2));
  if (!Number.isInteger(hour)) return false;
  if (window === "morning") return hour >= 5 && hour < 12;
  if (window === "afternoon") return hour >= 12 && hour < 18;
  return hour >= 18 && hour <= 23;
}

// 忽略全半角、大小写和空白差异后比较标题。
function normalizeMatchText(value: string): string {
  return Array.from(value.normalize("NFKC").toLowerCase())
    .filter((char) => char.trim().length > 0)
    .join("");
}

// 执行目标只接受标题的明确包含关系，近似专名另作为待确认候选。
function eventTitleMatchesStructuredTarget(eventTitle:string,targetTitle:string,_hasDateScope:boolean,_hasTimeScope:boolean):boolean{return normalizeMatchText(eventTitle).includes(normalizeMatchText(targetTitle));}
// 近似名称只能用于展示候选，不能成为自动修改或删除的目标。
function similarTitle(eventTitle:string,targetTitle:string):boolean{const left=normalizeMatchText(eventTitle),right=normalizeMatchText(targetTitle);const common=longestCommonSubsequenceLength(left,right);return common>=2&&common/right.length>=0.5;}

// 共同字符只用于发现相近候选，不能授予修改权限。
function longestCommonSubsequenceLength(left: string, right: string): number {
  const previous = Array(right.length + 1).fill(0);
  const current = Array(right.length + 1).fill(0);
  for (const leftChar of left) {
    for (let index = 0; index < right.length; index += 1) {
      current[index + 1] = leftChar === right[index] ? previous[index] + 1 : Math.max(previous[index + 1], current[index]);
    }
    previous.splice(0, previous.length, ...current);
    current.fill(0);
  }
  return previous[right.length];
}

// 从日历返回的时间中读取日期与时刻，不解析用户语义。
export function parseEventStart(start: string | undefined): { date?: string; startTime?: string } {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/.exec(start || "");
  return match ? { date: match[1], startTime: match[2] } : {};
}
