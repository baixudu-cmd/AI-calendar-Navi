// 关闭回执只授予短期只读核对；范围与预览号加密绑定，密钥仅保存在宿主密文仓库。
import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {normalizeScope} from '../persistence/shared.mjs';
import {PersonalDataError,personalFields,personalId} from './personal-contracts.mjs';
const MANAGEMENT={tenantId:'personal-receipt-management',userId:'personal-receipt-service'},KEYS='personal_receipt_keys',SLOT='personal-close-receipt-key-v1',AAD=Buffer.from('navi-personal-close-receipt:v1','utf8'),MAX_TTL=3600000;
// 无效、篡改和过期票据统一返回安全文案，不能回显密文、范围或解密异常。
function unavailable(){return new PersonalDataError('PERSONAL_CLOSE_RECEIPT_UNAVAILABLE','暂时无法核对这份关闭回执，请重新查看结果。');}
// 密钥指纹只用于固定材料校验，仓库从不保存原始加密密钥。
function fingerprint(key){return createHash('sha256').update('navi-personal-close-receipt-key-v1\0').update(key).digest('hex');}
// 已存在材料不可用时停止，不能悄悄换钥令旧票据失效。
function material(value){if(!value||value.version!==1||typeof value.key!=='string'||!(/^[A-Za-z0-9_-]{43}$/).test(value.key))throw unavailable();const key=Buffer.from(value.key,'base64url');if(key.length!==32||key.toString('base64url')!==value.key)throw unavailable();return key;}
// 只读查询不初始化密钥，也不会在票据数量增长时新增管理记录。
export function createPersonalReceiptService({repository,secretStore,clock=Date.now,ttlMs=MAX_TTL}={}){
 if(!repository?.transaction||!repository?.read||!secretStore?.get||!secretStore?.set||typeof clock!=='function'||!Number.isSafeInteger(ttlMs)||ttlMs<60000||ttlMs>MAX_TTL)throw new PersonalDataError('INVALID_PERSONAL_CONFIGURATION','关闭回执服务尚未配置。');
 // 注入时钟必须是有效毫秒值，用户不能提交自己的当前时间。
 function now(){const at=clock();if(!Number.isSafeInteger(at)||at<0)throw unavailable();return at;}
 // 管理范围的事务锁串行化跨宿主初次创建；写密文后提交失败时，下次沿用已有材料。
 async function issueKey(){try{return await repository.transaction(MANAGEMENT,async tx=>{const record=await tx.get(KEYS,'active'),stored=await secretStore.get(MANAGEMENT,SLOT);if(record){const key=material(stored);if(record.data.version!==1||record.data.fingerprint!==fingerprint(key))throw unavailable();return key;}let value=stored;if(value===undefined){value={version:1,key:randomBytes(32).toString('base64url'),createdAt:now()};await secretStore.set(MANAGEMENT,SLOT,value);}const key=material(value);await tx.put(KEYS,'active',{version:1,fingerprint:fingerprint(key),createdAt:now()},{expectedRevision:0});return key;});}catch{throw unavailable();}}
 // 查询仅读取既有材料和元数据；材料缺失或指纹冲突均不得触发重建。
 async function readKey(){try{const record=await repository.read(MANAGEMENT,KEYS,'active');if(!record||record.data.version!==1)throw unavailable();const key=material(await secretStore.get(MANAGEMENT,SLOT));if(record.data.fingerprint!==fingerprint(key))throw unavailable();return key;}catch{throw unavailable();}}
 // 宿主已经核验本人，且预览确实属于当前工作区后才签发回执票据。
 async function issue(scope,input){personalFields(input,['previewId']);scope=normalizeScope(scope);const previewId=personalId(input.previewId,'close'),at=now(),preview=await repository.read(scope,'personal_close_previews','current');if(!preview||preview.data.previewId!==previewId||preview.data.status!=='pending'||preview.data.expiresAt<=at)throw unavailable();const key=await issueKey(),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(AAD);const expiresAt=at+ttlMs,payload=JSON.stringify({version:1,scope,previewId,issuedAt:at,expiresAt}),encrypted=Buffer.concat([cipher.update(payload,'utf8'),cipher.final()]),receiptToken='pcr1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url');if(receiptToken.length>2048)throw unavailable();return {receiptToken,receiptExpiresAt:expiresAt};}
 // 公开查询只解密绑定对象并读取对应关闭状态，不授写权限、不返回个人或租户资料。
 async function check(input){
  personalFields(input,['receiptToken']);const token=input.receiptToken;if(typeof token!=='string'||token.length>2048||!/^pcr1\.[A-Za-z0-9_-]{60,}$/.test(token))throw unavailable();const encoded=token.slice(5),bytes=Buffer.from(encoded,'base64url');if(bytes.length<29||bytes.toString('base64url')!==encoded)throw unavailable();const key=await readKey();let payload;try{const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));decipher.setAAD(AAD);decipher.setAuthTag(bytes.subarray(12,28));payload=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8'));personalFields(payload,['version','scope','previewId','issuedAt','expiresAt']);personalFields(payload.scope,['tenantId','userId']);payload.scope=normalizeScope(payload.scope);personalId(payload.previewId,'close');const at=now();if(payload.version!==1||!Number.isSafeInteger(payload.issuedAt)||!Number.isSafeInteger(payload.expiresAt)||payload.issuedAt>at||payload.expiresAt<=at||payload.expiresAt<=payload.issuedAt||payload.expiresAt-payload.issuedAt>MAX_TTL)throw unavailable();}catch{throw unavailable();}
  const record=await repository.read(payload.scope,'personal_lifecycle','self'),matching=record?.data.closureId===payload.previewId;let status='not_confirmed';if(matching){if(!['closing','closed_retained'].includes(record.data.status))throw unavailable();status=record.data.status;}return {status,dataDisposition:'retained',externalCalendarsDeleted:false,upstreamOAuthRevoked:false,receiptExpiresAt:payload.expiresAt};
 }
 return {issue,check};
}
