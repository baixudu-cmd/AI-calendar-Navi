// 用量端口只接受有界计数、模型名称和配置价格，不接收聊天正文或账户凭据。
import {createHash} from 'node:crypto';

export class UsageError extends Error {constructor(code,message){super(message);this.name='UsageError';this.code=code;}}
// 原始调用标识只用于幂等摘要，不作为公开业务正文保存。
export function callKey(value){if(typeof value!=='string'||!value||value.length>500||/[\x00-\x1f\x7f]/.test(value))throw new UsageError('INVALID_CALL_ID','模型调用编号无效。');return 'call_'+createHash('sha256').update(value).digest('hex');}
// 计数必须能精确保存与比较，不能接受负数、小数或隐式转换。
export function count(value,name='计数'){if(!Number.isSafeInteger(value)||value<0)throw new UsageError('INVALID_USAGE_NUMBER',name+'无效。');return value;}
// 模型名称不允许夹带地址查询、换行或自由正文。
export function modelName(value){if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value))throw new UsageError('INVALID_MODEL','模型名称无效。');return value;}
// 错误只保存分类，不保存异常message和stack。
export function errorCode(value){if(value===undefined)return null;if(typeof value!=='string'||!/^[A-Z][A-Z0-9_]{0,79}$/.test(value))throw new UsageError('INVALID_ERROR_CODE','错误分类无效。');return value;}
// 日/月预算采用明确的个人时区，不能因为服务器换地区而提前重置。
export function usageWindow(policy,at){
 if(!policy||policy.enabled!==true)throw new UsageError('USAGE_NOT_ENABLED','此用户尚未开通模型用量。');
 if(!['day','month'].includes(policy.period)||typeof policy.timezone!=='string')throw new UsageError('INVALID_USAGE_POLICY','模型额度周期或时区无效。');
 const date=new Date(at);if(!Number.isFinite(date.getTime()))throw new UsageError('INVALID_CLOCK','用量时钟无效。');
 let parts;try{parts=new Intl.DateTimeFormat('en-CA',{timeZone:policy.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);}catch{throw new UsageError('INVALID_USAGE_POLICY','模型额度时区无效。');}
 const get=key=>parts.find(p=>p.type===key).value,local=get('year')+'-'+get('month')+(policy.period==='day'?'-'+get('day'):'');
 for(const key of ['callLimit','tokenLimit','maxConcurrentCalls'])if(policy[key]!==undefined)count(policy[key],key);
 if(policy.maxConcurrentCalls===0)throw new UsageError('INVALID_USAGE_POLICY','同时调用数量必须大于零。');
 return {id:'window_'+createHash('sha256').update(JSON.stringify([policy.period,policy.timezone,local])).digest('hex'),period:policy.period,timezone:policy.timezone,label:local};
}
// 同时兼容Chat Completions和Responses的实际计数；缺失或不一致时明确未知。
export function extractUsage(value){
 if(!value||typeof value!=='object')return null;
 const inputTokens=value.input_tokens??value.prompt_tokens,outputTokens=value.output_tokens??value.completion_tokens,cachedInputTokens=value.input_tokens_details?.cached_tokens??value.prompt_tokens_details?.cached_tokens??0;
 if(![inputTokens,outputTokens,cachedInputTokens].every(Number.isSafeInteger)||inputTokens<0||outputTokens<0||cachedInputTokens<0||cachedInputTokens>inputTokens||!Number.isSafeInteger(inputTokens+outputTokens))return null;
 if(value.total_tokens!==undefined&&value.total_tokens!==inputTokens+outputTokens)return null;
 return {inputTokens,outputTokens,cachedInputTokens,totalTokens:inputTokens+outputTokens};
}
// 价格由宿主配置，估算不等于供应商账单；缓存价格缺失时不猜测折扣。
export function estimateCost(usage,price){
 if(!usage||!price)return {status:'unknown',currency:null,estimatedMicros:null};
 if(typeof price.currency!=='string'||!/^[A-Z]{3}$/.test(price.currency)||![price.inputMicrosPerMillionTokens,price.outputMicrosPerMillionTokens].every(v=>Number.isSafeInteger(v)&&v>=0)||price.cachedInputMicrosPerMillionTokens!==undefined&&(!Number.isSafeInteger(price.cachedInputMicrosPerMillionTokens)||price.cachedInputMicrosPerMillionTokens<0))throw new UsageError('INVALID_MODEL_PRICE','模型计价配置无效。');
 if(usage.cachedInputTokens&&price.cachedInputMicrosPerMillionTokens===undefined)return {status:'unknown',currency:price.currency,estimatedMicros:null};
 const numerator=(usage.inputTokens-usage.cachedInputTokens)*price.inputMicrosPerMillionTokens+usage.outputTokens*price.outputMicrosPerMillionTokens+usage.cachedInputTokens*(price.cachedInputMicrosPerMillionTokens||0);
 if(!Number.isSafeInteger(numerator))throw new UsageError('USAGE_COUNTER_OVERFLOW','模型费用估算超出范围。');
 return {status:'estimated',currency:price.currency,estimatedMicros:Math.ceil(numerator/1000000)};
}
// 只复制端口明确支持的字段，避免额外属性悄悄落库。
export function exact(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!keys.includes(key)))throw new UsageError('INVALID_USAGE_INPUT','用量记录字段无效。');}
// 对象键顺序不影响JSON值，数组顺序和原undefined序列化含义继续保留。
function stableJson(value){return JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);}
// JSONB会调整对象键顺序；幂等核对必须比较结构，不能比较存储后的原字符串顺序。
export function same(a,b){return stableJson(a)===stableJson(b);}
