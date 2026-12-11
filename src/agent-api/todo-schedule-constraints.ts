import {withinTimeBounds} from '../scheduler/time-bounds.js';
import {overlapsExcludedWindows} from '../scheduler/excluded-windows.js';
// 单日推荐补齐真实待办约束并核对候选；无法满足时保留待办，不放宽限制或写入日历。
import type {SeedLiteItem,SeedPlanningFields} from '../seed-lite/index.js';
import type {ScheduleProposalItemInput} from '../scheduler/index.js';
import type {SchedulePreferredWindow} from '../contract/index.js';
import type {PendingScheduleState} from '../state/index.js';
import {DEFAULT_EVENT_DURATION_MINUTES} from '../calendar/time-interval.js';

export type ConstrainedScheduleItem=ScheduleProposalItemInput&SeedPlanningFields;
const DEFAULT_DURATION='duration_default_60',ESTIMATED_DURATION='duration_estimated',KNOWN_DURATION='duration_known',EXPLICIT_DURATION='duration_explicit',LEGACY_DURATION='duration_legacy_unverified';
const DURATION_CODES=[DEFAULT_DURATION,ESTIMATED_DURATION,KNOWN_DURATION,EXPLICIT_DURATION,LEGACY_DURATION];

// 将保存对象转为候选，仍保留独立的日期、时段和截止限制。
export function seedScheduleItem(seed:SeedLiteItem):ConstrainedScheduleItem{
  return {title:seed.title,sourceIds:[seed.seedId],...(seed.targetDate?{date:seed.targetDate}:seed.reminderAt?{date:seed.reminderAt.split(' ')[0]}:{}),...Object.fromEntries(['durationMinutes','durationEstimated','priority','deadline','preferredWindow','splitAllowed','minBlockMinutes','notes'].filter(key=>seed[key as keyof SeedLiteItem]!==undefined).map(key=>[key,seed[key as keyof SeedLiteItem]]))};
}

// 每个候选只继承自己关联的待办；用户本轮明确给出的用时优先。
export function inheritScheduleConstraints(items:ScheduleProposalItemInput[],seeds:SeedLiteItem[],origin:'explicit'|'pending'|'fallback'):{ok:true;items:ConstrainedScheduleItem[]}|{ok:false;message:string}{
  const active=new Map(seeds.filter(seed=>seed.status!=='shelved').map(seed=>[seed.seedId,seed]));
  const output:ConstrainedScheduleItem[]=[];
  for(const item of items){
    const ids=[...new Set((item.sourceIds||[]).filter(id=>active.has(id)||id.startsWith('seed_')))];
    if(ids.length>1)return {ok:false,message:`“${item.title}”关联了多件待办，需要分别核对各自的限制。`};
    const seed=ids.length?active.get(ids[0]):undefined;
    if(ids.length&&!seed)return {ok:false,message:`“${item.title}”关联的待办已变化，请先核对当前事项。`};
    const saved=seed?seedScheduleItem(seed):{};
    const explicitDuration=item.durationEstimated!==true&&item.durationMinutes!==undefined&&((origin==='explicit'&&!item.reasonCodes?.some(code=>DURATION_CODES.includes(code)))||(origin!=='fallback'&&!!item.reasonCodes?.includes(EXPLICIT_DURATION)));
    const duration=explicitDuration?item.durationMinutes:seed?.durationMinutes??item.durationMinutes;
    const previousCode=item.reasonCodes?.find(code=>DURATION_CODES.includes(code));
    const code=explicitDuration?EXPLICIT_DURATION:seed?.durationMinutes!==undefined?(seed.durationEstimated?ESTIMATED_DURATION:KNOWN_DURATION):item.durationEstimated===true?ESTIMATED_DURATION:previousCode||(origin==='pending'?LEGACY_DURATION:duration===undefined?DEFAULT_DURATION:origin==='fallback'?ESTIMATED_DURATION:KNOWN_DURATION);
    const durationMinutes=duration??DEFAULT_EVENT_DURATION_MINUTES;
    if(!Number.isSafeInteger(durationMinutes)||durationMinutes<1||durationMinutes>10080)return {ok:false,message:`“${item.title}”的用时需要1至10080之间的整数，尚未生成方案。`};
    output.push({...item,...saved,...(item.notes!==undefined?{notes:item.notes}:{}),title:item.title,sourceIds:item.sourceIds,durationMinutes,durationEstimated:[DEFAULT_DURATION,ESTIMATED_DURATION,LEGACY_DURATION].includes(code),reasonCodes:[...(item.reasonCodes||[]).filter(code=>!DURATION_CODES.includes(code)),code]});
  }
  return {ok:true,items:output};
}

// 日期和时段不同的待办不能通过一个全局条件被悄悄合并。
export function scheduleConstraintDate(items:ConstrainedScheduleItem[],input:{date?:string;preferredWindow?:SchedulePreferredWindow;preferredStartTime?:string;defaultDate?:string}):{ok:true;date:string;window?:SchedulePreferredWindow}|{ok:false;message:string}{
  const dates=[...new Set(items.map(item=>item.date).filter((date):date is string=>!!date))];
  if(!input.date&&dates.length>1)return {ok:false,message:'这些待办指定了不同日期，需要分别安排或生成多日规划。'};
  const date=input.date||dates[0]||input.defaultDate;
  if(!date)return {ok:false,message:'请先说明这次要安排哪一天。'};
  if(!input.date&&input.defaultDate&&items.some(item=>item.deadline&&item.deadline<input.defaultDate!))return {ok:false,message:'待办已超过原截止日期，请先核对新的安排。'};
  const windows=[...new Set(items.map(item=>item.preferredWindow).filter(Boolean))];
  if(!input.preferredWindow&&!input.preferredStartTime&&windows.length>1)return {ok:false,message:'这些待办指定了不同的上午、下午或晚间限制，需要分别安排或生成一天规划。'};
  for(const item of items)if(item.deadline&&date>item.deadline)return {ok:false,message:`“${item.title}”的截止日期是${item.deadline}，不能直接排到${date}；请先核对是否调整截止日。`};
  return {ok:true,date,window:input.preferredWindow||(input.preferredStartTime?undefined:windows[0])};
}

// 旧排程器可能将候选滑到更晚时段，返回前逐项检查实际起止。
export function filterConstrainedOptions(pending:PendingScheduleState,items:ConstrainedScheduleItem[],window:SchedulePreferredWindow|undefined):PendingScheduleState{
  const bounds:Record<SchedulePreferredWindow,[string,string]>={morning:['09:00','12:00'],afternoon:['12:00','18:00'],evening:['17:00','18:00'],later:['15:00','18:00']};
  const options=pending.options.filter(option=>option.items.every((candidate,index)=>{
    const constraint=items[index];if(!constraint||candidate.durationMinutes!==constraint.durationMinutes)return false;
    if(constraint.deadline&&candidate.date>constraint.deadline)return false;
    if(!withinTimeBounds(candidate.startTime,candidate.endTime,constraint,!!candidate.endDate&&candidate.endDate!==candidate.date))return false;
    if(candidate.endTime&&overlapsExcludedWindows(candidate.startTime,candidate.endTime,constraint.excludedWindows,!!candidate.endDate&&candidate.endDate!==candidate.date))return false;
    if(!window)return true;
    const [start,end]=bounds[window];return candidate.startTime>=start&&!!candidate.endTime&&candidate.endTime<=end&&(!candidate.endDate||candidate.endDate===candidate.date);
  })).map((option,index)=>({...option,optionNumber:index+1}));
  return {...pending,options};
}

// 来源标记沿用已有reasonCodes持久化，重启后仍能区分默认、估算和已知用时。
export function scheduleDurationNotice(pending:PendingScheduleState):string{
  const items=pending.options[0]?.items||[];
  const missing=items.filter(item=>item.reasonCodes?.includes(DEFAULT_DURATION));
  const estimated=items.filter(item=>item.reasonCodes?.includes(ESTIMATED_DURATION));
  const legacy=items.filter(item=>item.reasonCodes?.includes(LEGACY_DURATION));
  return [missing.length?`${missing.length===items.length?'未给用时，方案暂按每项':missing.map(item=>`“${item.title}”`).join('、')+'未给用时，暂按每项'}${DEFAULT_EVENT_DURATION_MINUTES}分钟估计，确认后才写入。`:'',...estimated.map(item=>`“${item.title}”暂按${item.durationMinutes}分钟估计，确认后才写入。`),...legacy.map(item=>`“${item.title}”的原方案未记录用时来源，仍暂按${item.durationMinutes}分钟估计，确认后才写入。`)].filter(Boolean).join('\n');
}
