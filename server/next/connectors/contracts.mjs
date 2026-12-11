// 连接器目录的范围、地址和错误合同；公开输出不包含账户授权或上游错误正文。
import {isIP} from 'node:net';
import {isPublicAddress} from '../../calendar-connectors/http.mjs';

export class ConnectorError extends Error{
 // 管理方法使用可识别的业务错误，旧日历适配另转换为结果合同。
 constructor(code,message){super(message);this.name='ConnectorError';this.code=code;}
}
// 范围只能由已验证身份的宿主传入，不从日历参数推导身份。
export function scopeValue(scope){if(!scope||typeof scope!=='object'||Array.isArray(scope))throw new ConnectorError('INVALID_SCOPE','需要可信的个人范围。');const out={};for(const key of ['tenantId','userId']){const value=scope[key];if(typeof value!=='string'||!value.trim()||value!==value.trim()||value.length>200||/[\x00-\x1f\x7f]/.test(value))throw new ConnectorError('INVALID_SCOPE','个人范围无效。');out[key]=value;}return out;}
// 序列化二元组，避免不同组织或个人的目录缓存碰撞。
export function scopeKey(scope){const s=scopeValue(scope);return JSON.stringify([s.tenantId,s.userId]);}
// 日历标识是目录生成的内部编号，不能把任意 URL 当成可写目标。
export function internalId(value){if(typeof value!=='string'||!/^cal_[a-f0-9]{64}$/.test(value))throw new ConnectorError('INVALID_TARGET','需要已登记的日历目标。');return value;}
// 字段只用于展示，不把复杂对象或过长值保存为名称。
export function label(value,fallback){if(value===undefined)return fallback;if(typeof value!=='string'||!value.trim()||value.length>240||/[\x00-\x1f\x7f]/.test(value))throw new ConnectorError('INVALID_ACCOUNT','日历账户名称无效。');return value.trim();}
// 初步阻止本地地址，实际 HTTP 连接仍由原连接器逐次 DNS 校验并固定公网地址。
export function publicUrl(value){let url;try{url=new URL(value);}catch{throw new ConnectorError('INVALID_URL','日历地址格式无效。');}const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443'||host==='localhost'||/\.(?:localhost|local|internal)$/.test(host)||isIP(host)&&!isPublicAddress(host))throw new ConnectorError('INVALID_URL','日历只接受公网 HTTPS 地址。');return url.href;}
// 日历的时区由宿主账户决定，日期比较不使用服务器机器的默认时区。
export function timezoneValue(value='Asia/Shanghai'){if(typeof value!=='string')throw new ConnectorError('INVALID_TIMEZONE','日历时区无效。');try{new Intl.DateTimeFormat('en',{timeZone:value});return value;}catch{throw new ConnectorError('INVALID_TIMEZONE','日历时区无效。');}}
// 查询保留旧业务的历史范围，同时明确拒绝倒置、无日期和任意来源覆盖。
export function queryValue(query,maxDays=366){const date=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(k=>!['date','range'].includes(k)))throw new ConnectorError('INVALID_QUERY','查询需要明确日期或日期范围。');let start,end;if(query.date!==undefined&&query.range===undefined&&date(query.date)){start=end=query.date;}else if(query.date===undefined&&query.range&&Object.keys(query.range).every(k=>['startDate','endDate'].includes(k))&&date(query.range.startDate)&&date(query.range.endDate)){start=query.range.startDate;end=query.range.endDate;}else throw new ConnectorError('INVALID_QUERY','查询日期无效。');if(end<start||Date.parse(end)-Date.parse(start)>86400000*(maxDays-1))throw new ConnectorError('INVALID_QUERY','查询日期范围无效或过长。');return {startDate:start,endDate:end,query:query.date?{date:start}:{range:{startDate:start,endDate:end}}};}
// 外部事件统一要求稳定编号与真实起止；读取坏数据不能被当成空查询。
export function requireEvent(event){if(!event||typeof event!=='object'||typeof event.id!=='string'||!event.id||event.id.length>4096||typeof event.title!=='string'||!event.title.trim()||event.title.length>2000||typeof event.start!=='string')throw new ConnectorError('INVALID_RESPONSE','日历来源返回的日程不完整。');return event;}
// 非预期异常只呈现通用业务说明，避免返回令牌或上游正文。
export function failure(error,message='日历操作未完成，请核对账户和日历状态。'){
 const code=error?.code;let resultCode='api_error';if(['NETWORK_FAILED','TIMEOUT','network_error'].includes(code))resultCode='network_error';if(['NOT_FOUND','not_found'].includes(code))resultCode='not_found';if(['INVALID_RESPONSE','invalid_response'].includes(code))resultCode='invalid_response';
 const known=error instanceof ConnectorError;return {ok:false,code:resultCode,message:known?error.message:message,...(typeof code==='string'&&/^[A-Za-z0-9_]{1,60}$/.test(code)?{reason:code}:{})};
}
