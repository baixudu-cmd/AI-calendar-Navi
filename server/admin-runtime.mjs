// 常驻进程的登录管理动作；宿主负责管理员身份校验，本模块不启动 HTTP 或输出凭据。
import { ensureHostId } from './chatgpt-host.mjs';
import { validClientId, validateHostId } from './chatgpt/sign-in.mjs';

// 只接受普通对象，避免把数组或任意标量当作管理请求。
function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

// 保存注册客户端前核对基本结构，身份令牌仍由原导入流程验证。
function validateRegistration(value, hostId) {
  if (!record(value) || Object.keys(value).some(key => !['clientId', 'hostId', 'issuer', 'profile'].includes(key)) || !validClientId(value.clientId)) throw new Error('ChatGPT 注册信息无效');
  validateHostId(value.hostId);
  if (value.hostId !== hostId || value.issuer !== 'https://auth.openai.com') throw new Error('ChatGPT 注册信息与当前服务器不一致');
  if (value.profile !== undefined) {
    const bounds = { id: 240, email: 320, name: 240 };
    if (!record(value.profile) || typeof value.profile.id !== 'string' || !value.profile.id.trim() || Object.entries(value.profile).some(([key, text]) => !Object.hasOwn(bounds, key) || typeof text !== 'string' || text.length > bounds[key])) throw new Error('ChatGPT 注册账户资料无效');
  }
  return structuredClone(value);
}

// 返回宿主可挂载的请求函数，只有这三个登录动作能够接触账户控制器。
export function createAdminHandler({ directory, secretStore, controller } = {}) {
  if (!secretStore || typeof secretStore.get !== 'function' || typeof secretStore.set !== 'function' || typeof controller?.handle !== 'function') throw new Error('登录管理依赖尚未准备');
  return async function request(envelope) {
    if (!record(envelope) || typeof envelope.action !== 'string' || (envelope.input !== undefined && !record(envelope.input))) throw new Error('登录管理请求无效');
    const { action, input = {} } = envelope;
    if (action === 'login_context') return { ok: true, hostId: await ensureHostId(directory), registration: await secretStore.get('chatgpt-registration') };
    if (action === 'registration_save') {
      if (Object.keys(input).some(key => key !== 'registration')) throw new Error('ChatGPT 注册参数无效');
      const registration = validateRegistration(input.registration, await ensureHostId(directory));
      await secretStore.set('chatgpt-registration', registration);
      return { ok: true };
    }
    if (action === 'credentials_import') return controller.handle('chatgpt_import', input);
    throw new Error('不支持此登录管理操作');
  };
}
