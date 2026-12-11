// 日历门户共用字段和错误合同；页面永远拿不到模型凭据、日历令牌或供应商错误正文。
import { createHash, randomBytes } from 'node:crypto';

export const FEISHU_CALLBACK = '/connect/feishu/callback';
export const FEISHU_PERSONAL_CALLBACK = '/connect/feishu/personal/callback';

export class PortalError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'PortalError'; this.code = code; this.status = status; }
}
// 请求只接受当前动作明确声明的字段。
export function fields(value, allowed) { if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw new PortalError('INVALID_PORTAL_INPUT', '请核对页面上的信息。'); }
// 随机凭据只在本次交接返回，仓库保存摘要。
export function randomToken() { return randomBytes(32).toString('base64url'); }
// 摘要用于定位，原凭据不作为数据库主键或日志字段。
export function digest(value) { return createHash('sha256').update(value).digest('hex'); }
// 只接受本服务签发的凭据格式，避免把任意对象或超长正文参与摘要。
export function token(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new PortalError('PORTAL_SESSION_EXPIRED', '链接已过期，请回微信发“日历设置”。', 401); return value; }
// 公网部署强制HTTPS，本机调试必须显式选择回环地址。
export function portalAddress(value, development = false) { let url; try { url = new URL(value); } catch { throw new PortalError('INVALID_PORTAL_CONFIG', '日历页面地址尚未配置。'); } if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname) || url.protocol !== 'https:' && !(development && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new PortalError('INVALID_PORTAL_CONFIG', '日历页面地址尚未配置。'); return url.origin; }
// 公开错误分类必须来自固定契约，不能直接传播第三方异常message。
export function publicError(error) {
  if (error instanceof PortalError) return error;
  const known = { FEISHU_APP_UNAVAILABLE: '这个飞书身份无法使用该应用，请检查应用的可用范围。', FEISHU_APP_CONFIGURATION: '请核对飞书应用的凭据和重定向地址。', FEISHU_SCOPE_REQUIRED: '飞书尚未授予所需日历权限，请重新授权。', FEISHU_OFFLINE_ACCESS_REQUIRED: '飞书尚未授予持续访问权限，请重新授权。', FEISHU_CODE_EXPIRED: '飞书授权已过期，请重新连接。', FEISHU_PKCE_FAILED: '飞书授权未能核对，请重新连接。', AUTH_REQUIRED: '日历授权未能通过，请核对专用密码或重新授权。', ACCOUNT_REVOKED: '这个日历账户已经断开，请重新连接。', ACCOUNT_PAUSED: 'Navi 已暂停，请先回微信发“恢复Navi”。', NETWORK_FAILED: '暂时连不上日历服务，可以稍后重试。', READ_ONLY: '这个日历没有写入权限，请选择其他日历。', SYNC_ENABLE_DISABLED: '目前可以查看同步预览，正式同步暂未开放。', PREVIEW_CHANGED: '日历已经有变化，请重新查看同步预览。', CONFIRMATION_REQUIRED: '请先查看最新预览，再确认同步。', CONFLICT_CHANGED: '这项日程又有变化，请重新查看双方内容。' };
  const message = Object.hasOwn(known,error?.code) ? known[error.code] : null; return new PortalError(message ? error.code : 'PORTAL_OPERATION_FAILED', message || '这次操作没有完成，请稍后重试。');
}
