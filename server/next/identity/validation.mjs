// 身份参数统一校验，阻止原型键、额外权限字段和无法归属的标识进入仓库。
import {domainToASCII} from 'node:url';
export class IdentityError extends Error {
  // 错误只给公开分类，不附账户记录或底层异常。
  constructor(code,message='身份核对未通过。'){super(message);this.name='IdentityError';this.code=code;}
}
// 只接受普通参数对象；嵌套通道报文由可信宿主核验器单独处理。
export function input(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.keys(value).some(key=>['__proto__','prototype','constructor'].includes(key)||!keys.includes(key)))throw new IdentityError('invalid_input','身份请求参数无效。');return value;}
// 标识不允许路径、控制字符或原型名称。
export function id(value){if(typeof value!=='string'||!value||value.length>160||!/^[A-Za-z0-9_.:@-]+$/.test(value)||['__proto__','prototype','constructor'].includes(value))throw new IdentityError('invalid_input','身份标识无效。');return value;}
// 地址按域名规范化并以不区分大小写的形式保持唯一。
export function email(value){if(typeof value!=='string'||value.length>254||/[\x00-\x20\x7f]/.test(value.trim()))throw new IdentityError('invalid_input','邮箱地址无效。');const parts=value.trim().split('@');if(parts.length!==2||!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/.test(parts[0])||parts[0].startsWith('.')||parts[0].endsWith('.')||parts[0].includes('..'))throw new IdentityError('invalid_input','邮箱地址无效。');const domain=domainToASCII(parts[1]).toLowerCase();if(!domain||domain.length>253||!domain.includes('.')||domain.split('.').some(label=>!label||label.length>63||!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)))throw new IdentityError('invalid_input','邮箱地址无效。');return parts[0].toLowerCase()+'@'+domain;}
// 个人显示名仅作展示，不授予成员或管理员权限。
export function name(value,fallback){if(value===undefined)return fallback;if(typeof value!=='string'||!value.trim()||value.length>100||/[\x00-\x1f\x7f]/.test(value))throw new IdentityError('invalid_input','名称无效。');return value.trim();}
// 密码长度有界，禁止将超大输入交给昂贵的密码运算。
export function password(value){if(typeof value!=='string'||value.length<12||Buffer.byteLength(value,'utf8')>1024)throw new IdentityError('invalid_input','密码需要至少12个字符，且不超过1024字节。');return value;}
// 随机凭据只接受本模块签发的固定格式。
export function token(value){if(typeof value!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value))throw new IdentityError('unauthorized');return value;}
// 限流标识由宿主提供，不保存原始IP或设备指纹。
export function client(value){if(value===undefined)return 'unspecified';if(typeof value!=='string'||!value||value.length>300)throw new IdentityError('invalid_input');return value;}
