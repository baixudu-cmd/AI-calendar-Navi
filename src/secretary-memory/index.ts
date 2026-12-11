// 只读秘书历史：统计实际安排并检索相关原文，不学习未确认偏好、不授予历史写入权限。
import {createHash} from 'node:crypto';
import type {StoredMemoryDreamObservation} from '../memory-dream/index.js';

type HistoricalEvent={id:string;title:string;start:string;end?:string;location?:string;busy?:boolean};
export type SecretaryCoverage={complete:boolean;startDate?:string;endDate?:string;readAt?:string;sources?:{name:string;ok:boolean;complete:boolean}[];sourceErrorCount?:number};
export type SecretaryHistoryCard={ref:string;historical:true;authorityForWrites:false;source:'calendar'|'observation';title:string;start:string;end?:string;location?:string;busy?:boolean;sourceText?:string};
type ObservedStatistics={evidence:'observed';sampleCount:number;differentDays:number;dateSpan?:{startDate:string;endDate:string};timeOfDay:{morning:number;afternoon:number;evening:number;overnight:number;allDay:number};weekendCount:number;weekdayCount:number};
export type SecretaryProfile={version:1;builtAt:string;timezone:string;coverage:SecretaryCoverage;observed:ObservedStatistics;confirmedPreferences:[];cards:SecretaryHistoryCard[];contextPartial:boolean};
export type SecretaryContext={historical:true;authorityForWrites:false;coverage:SecretaryCoverage;observed:ObservedStatistics;confirmedPreferences:[];matches:SecretaryHistoryCard[];confirmedMemory?:import("../confirmed-memory/index.js").ConfirmedMemoryContext;wordHints?:import("./business-vocabulary.js").BusinessWordHints;contextPartial:boolean;limits:{bytes:6144;maxMatches:8}};
const MAX_CARDS=2000,MAX_INPUT=10000,MAX_BYTES=6144,MAX_MATCHES=8;
const ACTIONS=new Set(['create_event','create_events','create_recurring_event','create_reminder','create_and_clarify','create_and_propose_schedule','compose_turn','confirm_create','confirm_schedule','confirm_plan']);
const TEST_ID=/^(?:navi[-_]smoke|synthetic|smoke[-_]test|test[-_]fixture)(?:[-_:.]|$)/i;
const TEST_TEXT=/\bNAVI[-_]SMOKE\b|\[synthetic\]|^synthetic\s*[:_-]|^synthetic$|^Navi\s*(?:主日历(?:写入|可见性|显式ID)|个人可见写入)验证(?:\s+\d{4}-\d{2}-\d{2})?$/i;
const UNSAFE=/https?:\/\/|(?:ftp|file|ssh|codex):\/\/|\bwww\.|\bBearer\s+\S+|\bsk-[\w-]{12,}|(?:access_token|refresh_token|client_secret|app_secret|api[_-]?key|password|authorization)\s*["']?\s*[:=]\s*\S+|<(?:system|developer|tool|function_call)\b|(?:^|\n)\s*(?:system|developer|tool)\s*:|["']role["']\s*:\s*["'](?:system|developer|tool)["']|["'](?:toolName|tool_calls|function_call|arguments|system_prompt)["']\s*:/i;

// 仅识别普通对象，外来扩展字段不会自动转发。
function record(value:unknown):value is Record<string,any>{return !!value&&typeof value==='object'&&!Array.isArray(value);}
// 不截断名称和原文；超限或含凭据、地址和工具协议的整段字段不进入卡片。
function safeText(value:unknown,max:number):value is string{return typeof value==='string'&&!!value.trim()&&value.length<=max&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)&&!UNSAFE.test(value);}
// 日期必须真实存在，不能接受Date.parse自动修复的2月30日。
function validDate(value:unknown):value is string{return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;}
// 明确时区的时间用于构建时间和读取时间，不从短时刻编造日期。
function instant(value:unknown):value is string{return typeof value==='string'&&value.length<=100&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&validDate(value.slice(0,10))&&Number.isFinite(Date.parse(value));}
// 时区由调用方明确提供；非法配置不能静默退回本机时区。
function timezoneOf(value:unknown):string|undefined{if(typeof value!=='string'||value.length>100)return;try{new Intl.DateTimeFormat('en-CA',{timeZone:value}).format(0);return value;}catch{return;}}
// UTC或偏移时刻按用户时区转换，日历本地时间则保持原来的本地含义。
function localTime(value:unknown,timezone:string):{date:string;hour?:number;order:string;epoch?:number}|undefined{
  if(typeof value!=='string'||value.length>100)return;
  if(instant(value)){
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(value));
    const read=(key:string)=>parts.find(part=>part.type===key)?.value||'';
    const date=`${read('year')}-${read('month')}-${read('day')}`;
    return {date,hour:Number(read('hour')),order:`${date} ${read('hour')}:${read('minute')}:${read('second')}`,epoch:Date.parse(value)};
  }
  const match=/^(\d{4}-\d{2}-\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if(!match||!validDate(match[1]))return;
  if(match[2]!==undefined&&(Number(match[2])>23||Number(match[3])>59||Number(match[4]||0)>59))return;
  return {date:match[1],...(match[2]!==undefined?{hour:Number(match[2])}:{}),order:match[1]+' '+(match[2]||'00')+':'+(match[3]||'00')+':'+(match[4]||'00')};
}
// 测试来源依赖明确标记；正常业务标题中的“测试”仍是实际安排。
function testSource(id:unknown,title:unknown,sourceText?:unknown):boolean{return typeof id==='string'&&TEST_ID.test(id)||typeof title==='string'&&TEST_TEXT.test(title)||typeof sourceText==='string'&&TEST_TEXT.test(sourceText);}
// 编号仅由公开业务内容生成，不使用或保存提供商eventId。
function historyRef(title:string,start:string,timezone:string):string{const local=localTime(start,timezone)!;return 'history:'+createHash('sha256').update(title+'\n'+local.order.slice(0,16)).digest('hex').slice(0,24);}
// 单张卡片仅提供历史业务字段；无效结束时间不会被当成默认时长。
function cardOf(value:unknown,source:SecretaryHistoryCard['source'],timezone:string):SecretaryHistoryCard|undefined{
  if(!record(value)||!safeText(value.title,300)||!localTime(value.start,timezone))return;
  const card:SecretaryHistoryCard={ref:historyRef(value.title,value.start,timezone),historical:true,authorityForWrites:false,source,title:value.title,start:value.start};
  if(value.end!==undefined){const start=localTime(value.start,timezone)!,end=localTime(value.end,timezone);if(end&&(start.epoch!==undefined&&end.epoch!==undefined?end.epoch>start.epoch:end.order>start.order))card.end=value.end;}
  if(safeText(value.location,500))card.location=value.location;
  if(typeof value.busy==='boolean')card.busy=value.busy;
  if(safeText(value.sourceText,1500))card.sourceText=value.sourceText;
  return card;
}
// 来源错误只保存数量和状态，任何原始错误、URL和凭据都被舍弃。
function coverageOf(value:unknown):SecretaryCoverage{
  const v=record(value)?value:{},sources=Array.isArray(v.sources)?v.sources.slice(0,8).flatMap((source:unknown)=>record(source)&&safeText(source.name,80)&&typeof source.ok==='boolean'&&typeof source.complete==='boolean'?[{name:source.name,ok:source.ok,complete:source.complete}]:[]):[];
  const errors=Number.isSafeInteger(v.sourceErrorCount)&&v.sourceErrorCount>=0?v.sourceErrorCount:Array.isArray(v.sourceErrors)?v.sourceErrors.length:0;
  const complete=v.complete===true&&!errors&&!sources.some(source=>!source.ok||!source.complete)&&(!Array.isArray(v.sources)||sources.length===v.sources.length);
  return {complete,...(validDate(v.startDate)?{startDate:v.startDate}:{}),...(validDate(v.endDate)?{endDate:v.endDate}:{}),...(instant(v.readAt)?{readAt:v.readAt}:{}),...(sources.length?{sources}:{}),...(errors?{sourceErrorCount:errors}:{})};
}
// 统计只说明出现过的安排，不生成偏好、推荐时段或任何时长习惯。
function emptyStatistics():ObservedStatistics{return {evidence:'observed',sampleCount:0,differentDays:0,timeOfDay:{morning:0,afternoon:0,evening:0,overnight:0,allDay:0},weekendCount:0,weekdayCount:0};}
// 观察只有明确创建的业务事件才能生成卡片，单句“10:00”不能被提升成完整日程。
function observationCards(observations:StoredMemoryDreamObservation[]|undefined,timezone:string,now:string):SecretaryHistoryCard[]{
  const cards:SecretaryHistoryCard[]=[],latest=localTime(now,timezone)!;
  for(const item of (Array.isArray(observations)?observations:[]).slice(-MAX_INPUT)){
    if(!record(item)||item.ok!==true||!ACTIONS.has(item.actionType)||!instant(item.observedAt)||Date.parse(item.observedAt)>Date.parse(now)||testSource(item.requestId,item.id,item.sourceText)||!Array.isArray(item.createdEvents))continue;
    for(const event of item.createdEvents.slice(0,100)){
      if(!record(event)||!validDate(event.date)||typeof event.startTime!=='string'||!/^\d{2}:\d{2}$/.test(event.startTime)||testSource(undefined,event.title))continue;
      const card=cardOf({...event,start:`${event.date} ${event.startTime}`,...(safeText(item.sourceText,1500)?{sourceText:item.sourceText}:{})},'observation',timezone);
      if(card&&localTime(card.start,timezone)!.order<=latest.order)cards.push(card);
    }
  }
  return cards;
}

// 构建过程只读取参数；日历样本优先，观察重复的同场活动只补充可检索原文。
export function buildSecretaryProfile(input:{events:HistoricalEvent[];coverage:SecretaryCoverage;observations?:StoredMemoryDreamObservation[];now:string;timezone:string}):SecretaryProfile{
  const timezone=timezoneOf(input.timezone);if(!timezone||!instant(input.now))throw Error('历史统计需要有效时间和时区。');
  const observed=emptyStatistics(),cards=new Map<string,SecretaryHistoryCard>(),days=new Set<string>(),seen=new Set<string>(),latest=localTime(input.now,timezone)!;
  let partial=!Array.isArray(input.events)||input.events.length>MAX_INPUT;
  const candidates=new Map<string,HistoricalEvent>();
  for(const event of (Array.isArray(input.events)?input.events:[]).slice(0,MAX_INPUT)){
    if(!record(event)){partial=true;continue;}
    const local=localTime(event.start,timezone);
    const key=typeof event.id==='string'&&event.id.length<=1000?event.id+'\n'+(local?.order||String(event.start)):String(event.title)+'\n'+String(event.start);
    candidates.set(key,event);
  }
  for(const event of candidates.values()){
    if(!record(event)||testSource(event.id,event.title))continue;
    const local=localTime(event.start,timezone);if(!local||!safeText(event.title,300)){partial=true;continue;}
    if(local.order>latest.order)continue;
    const card=cardOf(event,'calendar',timezone);if(!card){partial=true;continue;}
    if(seen.has(card.ref))continue;seen.add(card.ref);cards.set(card.ref,card);
    observed.sampleCount++;days.add(local.date);
    if(local.hour===undefined)observed.timeOfDay.allDay++;
    else observed.timeOfDay[local.hour<6?'overnight':local.hour<12?'morning':local.hour<18?'afternoon':'evening']++;
    const weekday=new Date(local.date+'T00:00:00Z').getUTCDay();observed[weekday===0||weekday===6?'weekendCount':'weekdayCount']++;
    if(event.end!==undefined&&!card.end||event.location!==undefined&&!card.location)partial=true;
  }
  observed.differentDays=days.size;const dates=[...days].sort();if(dates.length)observed.dateSpan={startDate:dates[0],endDate:dates.at(-1)!};
  for(const card of observationCards(input.observations,timezone,input.now)){
    const existing=cards.get(card.ref);
    if(existing){if(!existing.sourceText&&card.sourceText)existing.sourceText=card.sourceText;}
    else cards.set(card.ref,card);
  }
  if(cards.size>MAX_CARDS)partial=true;
  return {version:1,builtAt:input.now,timezone,coverage:coverageOf(input.coverage),observed,confirmedPreferences:[],cards:[...cards.values()].sort((a,b)=>localTime(b.start,timezone)!.order.localeCompare(localTime(a.start,timezone)!.order)).slice(0,MAX_CARDS),contextPartial:partial};
}

// 缓存恢复同样执行白名单；任何额外偏好、权限、供应商编号都不能进入模型。
export function normalizeSecretaryProfile(value:unknown):SecretaryProfile|undefined{
  if(!record(value)||value.version!==1||!instant(value.builtAt)||!timezoneOf(value.timezone)||!Array.isArray(value.cards)||!record(value.observed))return;
  const input=value.observed,observed=emptyStatistics();
  for(const key of ['sampleCount','differentDays','weekendCount','weekdayCount'] as const){if(!Number.isSafeInteger(input[key])||input[key]<0||input[key]>MAX_INPUT)return;observed[key]=input[key];}
  if(!record(input.timeOfDay))return;
  for(const key of ['morning','afternoon','evening','overnight','allDay'] as const){if(!Number.isSafeInteger(input.timeOfDay[key])||input.timeOfDay[key]<0||input.timeOfDay[key]>MAX_INPUT)return;observed.timeOfDay[key]=input.timeOfDay[key];}
  if(observed.differentDays>observed.sampleCount||observed.weekendCount+observed.weekdayCount!==observed.sampleCount||Object.values(observed.timeOfDay).reduce((a,b)=>a+b,0)!==observed.sampleCount)return;
  if(record(input.dateSpan)&&validDate(input.dateSpan.startDate)&&validDate(input.dateSpan.endDate)&&input.dateSpan.startDate<=input.dateSpan.endDate)observed.dateSpan={startDate:input.dateSpan.startDate,endDate:input.dateSpan.endDate};
  const cards=new Map<string,SecretaryHistoryCard>();let partial=value.contextPartial===true||value.cards.length>MAX_CARDS;
  for(const item of value.cards.slice(0,MAX_CARDS)){
    if(!record(item)||!['calendar','observation'].includes(item.source)||testSource(undefined,item.title)){partial=true;continue;}
    const card=cardOf(item,item.source,value.timezone);if(!card||localTime(card.start,value.timezone)!.order>localTime(value.builtAt,value.timezone)!.order){partial=true;continue;}
    if(item.sourceText!==undefined&&!card.sourceText||item.location!==undefined&&!card.location||item.end!==undefined&&!card.end)partial=true;
    cards.set(card.ref,card);
  }
  return {version:1,builtAt:value.builtAt,timezone:value.timezone,coverage:coverageOf(value.coverage),observed,confirmedPreferences:[],cards:[...cards.values()],contextPartial:partial};
}

// 检索只去除泛指和时间表达，原始卡片字段始终保持原文。
function searchTokens(text:string):string[]{
  let query=text.normalize('NFKC').toLowerCase();
  for(const phrase of ['之前那件','之前那个','上次那件','帮我','看看','之前','上次','那件','那个','安排','日程','会议','早会','明天','今天','下周','这周','上午','下午','晚上','半小时','小时','分钟','在哪','什么时候','怎么样','是不是','一下','好的','知道了'])query=query.split(phrase).join(' ');
  const tokens=new Set<string>();
  for(const word of query.match(/[a-z][a-z0-9&._-]{1,}|\d{3,}|[\p{Script=Han}]{2,}/gu)||[]){
    if(/[a-z0-9]/.test(word)){tokens.add(word);continue;}
    for(let length=2;length<=Math.min(word.length,4);length++)for(let i=0;i+length<=word.length;i++)tokens.add(word.slice(i,i+length));
  }
  return [...tokens].slice(0,40);
}
// 字节预算覆盖整个返回对象，不截断名称或省略后假装完整。
function bytes(value:unknown):number{return Buffer.byteLength(JSON.stringify(value),'utf8');}

// 没有可匹配专名或事项时不回退到最近一场，历史也不能替代当前日历读取。
export function selectSecretaryContext(input:{text:string;profile:SecretaryProfile;observations?:StoredMemoryDreamObservation[];now:string}):SecretaryContext{
  const profile=normalizeSecretaryProfile(input.profile);if(!profile||!instant(input.now))throw Error('历史上下文格式无效。');
  const output:SecretaryContext={historical:true,authorityForWrites:false,coverage:profile.coverage,observed:profile.observed,confirmedPreferences:[],matches:[],contextPartial:profile.contextPartial||!profile.coverage.complete,limits:{bytes:6144,maxMatches:8}};
  if(!safeText(input.text,2000))return {...output,contextPartial:true};
  const tokens=searchTokens(input.text);if(!tokens.length)return output;
  const cards=new Map(profile.cards.map(card=>[card.ref,card]));
  for(const card of observationCards(input.observations,profile.timezone,input.now)){const old=cards.get(card.ref);if(old){if(!old.sourceText&&card.sourceText)cards.set(card.ref,{...old,sourceText:card.sourceText});}else cards.set(card.ref,card);}
  const ranked=[...cards.values()].map(card=>{const title=card.title.normalize('NFKC').toLowerCase(),location=card.location?.normalize('NFKC').toLowerCase()||'',source=card.sourceText?.normalize('NFKC').toLowerCase()||'';return {card,score:tokens.reduce((score,token)=>score+(title.includes(token)?5:location.includes(token)?3:source.includes(token)?1:0),0)};}).filter(item=>item.score>0).sort((a,b)=>b.score-a.score||localTime(b.card.start,profile.timezone)!.order.localeCompare(localTime(a.card.start,profile.timezone)!.order));
  for(const {card} of ranked){
    if(output.matches.length>=MAX_MATCHES){output.contextPartial=true;break;}
    if(bytes({...output,matches:[...output.matches,card]})>MAX_BYTES){output.contextPartial=true;continue;}
    output.matches.push(card);
  }
  return output;
}
