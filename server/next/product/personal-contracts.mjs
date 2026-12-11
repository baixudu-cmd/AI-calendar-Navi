// 个人资料接口采用闭合字段、短期凭据和固定错误；生命周期服务与导出服务共用。
import {createHash,timingSafeEqual} from 'node:crypto';
export const PERSONAL_COLLECTIONS=Object.freeze({exports:'personal_exports',previews:'personal_close_previews',lifecycle:'personal_lifecycle'});
export class PersonalDataError extends Error {
 // 公开错误不携带私有仓库正文或认证资料。
 constructor(code,message){super(message);this.name='PersonalDataError';this.code=code;}
}
// 只接受接口声明的字段，不能夹带归属、权限或保留策略。
export function personalFields(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.keys(value).some(key=>!allowed.includes(key)))throw new PersonalDataError('INVALID_PERSONAL_INPUT','请核对个人资料操作。');}
// 编号只用于定位同一人的记录，不能自行提供路径。
export function personalId(value,prefix){if(typeof value!=='string'||!new RegExp('^'+prefix+'_[a-f0-9-]{36}$').test(value))throw new PersonalDataError('PERSONAL_RECORD_UNAVAILABLE','没有找到这份记录，或记录已失效。');return value;}
// 凭据只保存摘要，公开输入不能被隐式转成字符串。
export function personalDigest(value){return createHash('sha256').update(value).digest('hex');}
// 恒定长度比较避免把记录是否存在变成原始凭据回显。
export function personalProof(value,expected){return typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value)&&typeof expected==='string'&&/^[a-f0-9]{64}$/.test(expected)&&timingSafeEqual(Buffer.from(personalDigest(value),'hex'),Buffer.from(expected,'hex'));}
// 所有批量读取有明确上限，不能把未读完的资料当作完整导出或空阻塞列表。
export async function personalRows(tx,collection,{maxRows=10000,pageSize=200}={}){const result=[];let cursor=0;for(;;){const batch=await tx.list(collection,{afterSequence:cursor,limit:pageSize});result.push(...batch);if(result.length>maxRows)throw new PersonalDataError('PERSONAL_DATA_CAPACITY','资料量超过本次处理上限，本次没有截断或生成不完整结果。');if(batch.length<pageSize)return result;cursor=batch.at(-1).sequence;}}
// 生命周期检查需与业务领取或修改处在同一事务中，不能由请求正文声明已开放。
export async function assertPersonalOpenInTransaction(tx){const state=(await tx.get(PERSONAL_COLLECTIONS.lifecycle,'self'))?.data;if(state&&state.status!=='active')throw new PersonalDataError('WORKSPACE_CLOSED','当前Navi工作区已关闭，未继续执行。');}
