// 迁移输入只能是有界JSON和已核对归属，不读取路径、凭据或外部状态。
import {createHash} from 'node:crypto';
export class MigrationError extends Error {
 // 错误分类用于预览和宿主验收，不附带原始快照或敏感字段值。
 constructor(code,message='导入计划无法通过核对。'){super(message);this.name='MigrationError';this.code=code;}
}
export const COLLECTIONS=new Set(['core_state','core_user','messages','operations','migration_sources','migration_sessions','migration_reminders','proactive_sent','migration_proactive']);
// 确定性摘要同时用于对象命名和计划完整性核对。
export function hash(value){return createHash('sha256').update(typeof value==='string'?value:JSON.stringify(stable(value))).digest('hex');}
// 与业务核心保持相同的JSON编号及消息指纹，附件字段顺序不会被迁移器改写。
export function coreHash(value){return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
// 对象键排序不改变数组顺序，重复执行相同输入得到相同计划摘要。
export function stable(value){if(Array.isArray(value))return value.map(stable);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));return value;}
// JSON预算阻止超大或带执行能力的快照；敏感字段必须由调用方先排除。
export function json(value){let nodes=0;const seen=new Set();function check(item,depth){if(++nodes>200000||depth>60)throw new MigrationError('snapshot_budget');if(item===null||typeof item==='string'||typeof item==='boolean'||typeof item==='number'&&Number.isFinite(item))return;if(!item||typeof item!=='object'||seen.has(item)||!Array.isArray(item)&&![Object.prototype,null].includes(Object.getPrototypeOf(item)))throw new MigrationError('invalid_snapshot');seen.add(item);for(const key of Object.keys(item)){if(['__proto__','prototype','constructor'].includes(key))throw new MigrationError('invalid_snapshot');if(/^(?:credentials|token|secret|password|passwordHash|access_?token|refresh_?token|clientSecret|privateKey|signingKey|apiKey|authorization)$/i.test(key))throw new MigrationError('credentials_not_allowed','导入快照不能包含账户凭据。');check(item[key],depth+1);}seen.delete(item);}check(value,0);const encoded=JSON.stringify(value);if(Buffer.byteLength(encoded)>16*1024*1024)throw new MigrationError('snapshot_budget');return JSON.parse(encoded);}
// 只接受约定字段，避免把旧配置或身份管理内容顺手带入。
export function shape(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.keys(value).some(key=>!keys.includes(key)||['__proto__','prototype','constructor'].includes(key)))throw new MigrationError('invalid_input');return value;}
// 业务名字可以保留中文；仓库编号始终由摘要生成，不使用原文拼路径。
export function text(value,max=200){if(typeof value!=='string'||!value.trim()||value.length>max||/[\x00-\x1f\x7f]/.test(value)||['__proto__','prototype','constructor'].includes(value))throw new MigrationError('invalid_input');return value;}
// 可信scope由宿主完成身份与资料所有者核对，迁移代码不根据聊天内容猜归属。
export function scope(value){shape(value,['tenantId','userId']);return {tenantId:text(value.tenantId),userId:text(value.userId)};}
// 每次应用和检查都同时核对目标组织与个人。
export function sameScope(a,b){return a.tenantId===b.tenantId&&a.userId===b.userId;}
// 日历目标使用新目录locator，不接受原URL、令牌或任意provider事件参数。
export function target(value){shape(value,['version','accountId','calendarId','provider','timezone']);if(value.version!==1||!['feishu','microsoft','caldav','ics'].includes(value.provider))throw new MigrationError('invalid_target');const result={version:1,accountId:text(value.accountId),calendarId:text(value.calendarId),provider:value.provider,timezone:text(value.timezone)};try{new Intl.DateTimeFormat('zh-CN',{timeZone:result.timezone});}catch{throw new MigrationError('invalid_target');}return result;}
// 只有完整映射后的目录引用能作为候选事件编号。
export function eventRef(value){const match=typeof value==='string'&&/^evt_[a-f0-9]{64}(?:_(-?\d+))?$/.exec(value);if(!match||match[1]!==undefined&&!Number.isSafeInteger(Number(match[1])))throw new MigrationError('invalid_mapping');return value;}
// 原来源中的对象编号保留在provenance，当前对象使用独立命名空间。
export function namespaced(prefix,sourceId,oldId){return prefix+hash([sourceId,oldId]);}
