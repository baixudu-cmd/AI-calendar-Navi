// 服务器运行概况只记录固定组件、结果和错误分类，不记录聊天、供应商正文或密钥。
import {createHash} from 'node:crypto';
import {normalizeScope} from '../persistence/shared.mjs';

const EVENTS='product_operation_events',BUCKETS='product_operation_days',HEALTH='product_component_health';
const COMPONENTS=['wechat','queue','model','calendar','reminder','briefing','sync','identity'];
const OUTCOMES=['succeeded','failed','uncertain','skipped'];
export class OperationsError extends Error{constructor(code,message){super(message);this.name='OperationsError';this.code=code;}}
// 自由正文不属于运营指标输入，未知字段直接拒绝。
function fields(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!allowed.includes(key)))throw new OperationsError('INVALID_METRIC_INPUT','运行记录字段无效。');}
// 操作编号只存摘要，避免把外部平台标识或调用方正文带入公开概况。
function eventId(value){if(typeof value!=='string'||!value||value.length>500||/[\x00-\x1f\x7f]/.test(value))throw new OperationsError('INVALID_METRIC_ID','运行记录编号无效。');return 'event_'+createHash('sha256').update(value).digest('hex');}
// 公开错误仅接受简短分类，不能直接传入异常message。
function code(value){if(value===undefined)return null;if(typeof value!=='string'||!/^[A-Z][A-Z0-9_]{0,79}$/.test(value))throw new OperationsError('INVALID_METRIC_CODE','运行错误分类无效。');return value;}
// 精确整数计数不可溢出，避免概况悄悄出现负数。
function add(value,increment=1){const result=value+increment;if(!Number.isSafeInteger(result)||result<0)throw new OperationsError('METRIC_OVERFLOW','运行记录计数需要核对。');return result;}
// 日界按显式运营时区生成，不随宿主时区改变。
function day(at,timezone){let parts;try{parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(at));}catch{throw new OperationsError('INVALID_METRIC_CLOCK','运行记录时钟或时区无效。');}return ['year','month','day'].map(key=>parts.find(p=>p.type===key).value).join('-');}
// 聚合结果中不出现个人日程标题和原始操作编号。
function empty(label,bounds){return {day:label,count:0,outcomes:Object.fromEntries(OUTCOMES.map(key=>[key,0])),components:{},errors:{},durationMs:0,latencyBoundsMs:[...bounds],latencyBuckets:Array(bounds.length+1).fill(0)};}
// 组件限定在宿主明确接入的业务角色。
function component(value){if(!COMPONENTS.includes(value))throw new OperationsError('INVALID_METRIC_COMPONENT','运行组件无效。');return value;}
// 只读取有界日期范围，避免运营页扫描全部聊天或执行记录。
function daysBetween(from,to){const valid=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;if(!valid(from)||!valid(to))throw new OperationsError('INVALID_METRIC_RANGE','运行概况日期无效。');const start=Date.parse(from+'T00:00:00Z'),end=Date.parse(to+'T00:00:00Z'),count=(end-start)/86400000+1;if(count<1||count>31)throw new OperationsError('INVALID_METRIC_RANGE','运行概况最多查看31天。');return Array.from({length:count},(_,index)=>new Date(start+index*86400000).toISOString().slice(0,10));}
// 宿主负责验证管理者或本人身份；模块不会发送告警消息或执行恢复命令。
export function createOperationsService({repository,clock=Date.now,timezone='UTC',latencyBoundsMs=[1000,3000,10000,30000]}={}){
 if(!repository?.transaction||!repository?.read||!repository?.list||typeof clock!=='function')throw new OperationsError('MISSING_OPERATIONS_PORT','运行概况需要仓库与时钟。');
 if(!Array.isArray(latencyBoundsMs)||latencyBoundsMs.length>12||latencyBoundsMs.some((v,index)=>!Number.isSafeInteger(v)||v<1||index&&v<=latencyBoundsMs[index-1]))throw new OperationsError('INVALID_LATENCY_BOUNDS','运行耗时区间无效。');const bounds=[...latencyBoundsMs];day(clock(),timezone);
 // 相同操作只统计一次，编号相同但分类变化时要求宿主另行核对。
 async function record(scope,input){scope=normalizeScope(scope);fields(input,['operationId','component','outcome','durationMs','errorCode']);const id=eventId(input.operationId),kind=component(input.component);if(!OUTCOMES.includes(input.outcome)||!Number.isSafeInteger(input.durationMs)||input.durationMs<0)throw new OperationsError('INVALID_METRIC_OUTCOME','运行结果或耗时无效。');const event={component:kind,outcome:input.outcome,durationMs:input.durationMs,errorCode:code(input.errorCode)},at=clock(),label=day(at,timezone);
  return repository.transaction(scope,async tx=>{const prior=await tx.get(EVENTS,id);if(prior){if(JSON.stringify(prior.data.event)!==JSON.stringify(event))throw new OperationsError('METRIC_EVENT_CONFLICT','同一操作的运行结果已经变化。');return {created:false,id};}const row=await tx.get(BUCKETS,label),bucket=structuredClone(row?.data||{...empty(label,bounds),timezone});if(bucket.timezone!==timezone)throw new OperationsError('METRIC_TIMEZONE_CHANGED','运行概况时区与原记录不同。');bucket.count=add(bucket.count);bucket.outcomes[event.outcome]=add(bucket.outcomes[event.outcome]);bucket.components[kind]=add(bucket.components[kind]||0);bucket.durationMs=add(bucket.durationMs,event.durationMs);const bucketBounds=bucket.latencyBoundsMs;if(!Array.isArray(bucketBounds))throw new OperationsError('METRIC_BUCKET_NEEDS_REVIEW','运行耗时分组需要核对。');let index=bucketBounds.findIndex(bound=>event.durationMs<=bound);if(index<0)index=bucketBounds.length;bucket.latencyBuckets[index]=add(bucket.latencyBuckets[index]);if(event.errorCode){const error=Object.hasOwn(bucket.errors,event.errorCode)||Object.keys(bucket.errors).length<64?event.errorCode:'OTHER_ERROR';bucket.errors[error]=add(bucket.errors[error]||0);}await tx.put(EVENTS,id,{event,at:new Date(at).toISOString(),day:label},{expectedRevision:0});await tx.put(BUCKETS,label,bucket,{expectedRevision:row?.revision||0});return {created:true,id};});
 }
 // 仅保存宿主探针已经确认的组件状态，不根据“没有错误”伪造健康结论。
 async function setHealth(scope,input){scope=normalizeScope(scope);fields(input,['component','state','errorCode']);const kind=component(input.component);if(!['healthy','degraded','unavailable'].includes(input.state))throw new OperationsError('INVALID_COMPONENT_HEALTH','运行组件状态无效。');const snapshot={component:kind,state:input.state,errorCode:code(input.errorCode),observedAt:new Date(clock()).toISOString()};await repository.transaction(scope,async tx=>{const row=await tx.get(HEALTH,kind);await tx.put(HEALTH,kind,snapshot,{expectedRevision:row?.revision||0});});return snapshot;}
 // 没有探针数据的组件明确为未知，过期时间由调用方用于告警判断。
 async function summary(scope,{from=day(clock(),timezone),to=from}={}){scope=normalizeScope(scope);const labels=daysBetween(from,to),total=empty(null,bounds),daily=[];let firstBounds=null,mixedBounds=false;for(const label of labels){const row=await repository.read(scope,BUCKETS,label),bucket=row?.data||{...empty(label,bounds),timezone};if(bucket.timezone!==timezone)throw new OperationsError('METRIC_TIMEZONE_CHANGED','运行概况时区与原记录不同。');daily.push(bucket);total.count=add(total.count,bucket.count);total.durationMs=add(total.durationMs,bucket.durationMs);for(const key of OUTCOMES)total.outcomes[key]=add(total.outcomes[key],bucket.outcomes[key]);for(const [key,value]of Object.entries(bucket.components))total.components[key]=add(total.components[key]||0,value);for(const [key,value]of Object.entries(bucket.errors))total.errors[key]=add(total.errors[key]||0,value);if(bucket.count){if(!Array.isArray(bucket.latencyBoundsMs))mixedBounds=true;else if(firstBounds===null){firstBounds=bucket.latencyBoundsMs;total.latencyBuckets=Array(firstBounds.length+1).fill(0);}else if(JSON.stringify(firstBounds)!==JSON.stringify(bucket.latencyBoundsMs))mixedBounds=true;if(!mixedBounds)for(const [index,value]of bucket.latencyBuckets.entries())total.latencyBuckets[index]=add(total.latencyBuckets[index],value);}}
  const health=[];for(const kind of COMPONENTS){const row=await repository.read(scope,HEALTH,kind);health.push(row?.data||{component:kind,state:'unknown',errorCode:null,observedAt:null});}total.latencyBoundsMs=mixedBounds?null:(firstBounds||bounds);if(mixedBounds)total.latencyBuckets=null;return {timezone,from,to,latencyBoundsMs:total.latencyBoundsMs,total,daily,health};
 }
 // 详细记录仍只含分类指标，按游标读取，不加载其他业务集合。
 async function recent(scope,{afterSequence=0,limit=100}={}){scope=normalizeScope(scope);const rows=await repository.list(scope,EVENTS,{afterSequence,limit});return {items:rows.map(row=>({id:row.id,sequence:row.sequence,...row.data})),afterSequence:rows.at(-1)?.sequence||afterSequence};}
 return {record,setHealth,summary,recent};
}
