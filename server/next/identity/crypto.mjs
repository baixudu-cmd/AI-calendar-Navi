// 密码采用Node标准scrypt，随机凭据只生成随机字节并在仓库保存SHA-256摘要。
import {randomBytes,scrypt as nodeScrypt,timingSafeEqual,createHash} from 'node:crypto';
import {promisify} from 'node:util';
const scrypt=promisify(nodeScrypt),PARAMETERS={N:16384,r:8,p:1,maxmem:64*1024*1024};
// 用长度明确的JSON结构生成索引，避免拼接碰撞。
export function digest(value){return createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');}
// 原始令牌仅在签发时交给调用方或宿主投递回调。
export function issueToken(){return randomBytes(32).toString('base64url');}
// 每个密码独立随机盐，编码保留固定算法版本。
export async function hashPassword(value){const salt=randomBytes(16),key=await scrypt(value,salt,64,PARAMETERS);return 'scrypt-v1$'+salt.toString('hex')+'$'+Buffer.from(key).toString('hex');}
// 非法编码也执行标准运算，登录失败不暴露账户是否存在。
export async function verifyPassword(value,encoded){const valid=typeof encoded==='string'&&/^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(encoded);const parts=valid?encoded.split('$'):['','00'.repeat(16),'00'.repeat(64)];const actual=Buffer.from(await scrypt(value,Buffer.from(parts[1],'hex'),64,PARAMETERS));return timingSafeEqual(actual,Buffer.from(parts[2],'hex'))&&valid;}
