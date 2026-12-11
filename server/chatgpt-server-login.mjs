// 直接在服务器完成 ChatGPT 登录，浏览器通过临时 SSH 转发访问回调，凭据从不落到桌面。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { beginSignIn } from './chatgpt/index.mjs';
import { createModelController, ensureHostId } from './chatgpt-host.mjs';
import { createServerSecretStore } from './secure-store.mjs';
import { createRuntimeInvoker } from './runtime-rpc.mjs';
import { validateHostId } from './chatgpt/sign-in.mjs';

// 先可靠导入凭据，再让 OAuth 回调显示成功；常驻宿主可注入自身控制器或导入接口。
export async function serverSignIn(config, options = {}) {
  const { onWaiting = value => process.stdout.write(`${JSON.stringify(value)}\n`), requestPlanConsent = false,
    controller: suppliedController, importCredentials, hostId: suppliedHostId, onRegistration: suppliedRegistrationWriter,
    secretStore: suppliedStore, beginSignIn: startSignIn = beginSignIn } = options;
  // 远程管理员提供完整授权上下文时，登录进程不打开或写入账户文件。
  const needsStore = !Object.hasOwn(options, 'registration') || !suppliedRegistrationWriter || (!suppliedController && !importCredentials);
  const secretStore = suppliedStore || (needsStore ? await createServerSecretStore(config.directory) : null);
  const hostId = suppliedHostId || await ensureHostId(config.directory);
  const registration = Object.hasOwn(options, 'registration') ? options.registration : await secretStore.get('chatgpt-registration');
  const onRegistration = suppliedRegistrationWriter || (value => secretStore.set('chatgpt-registration', value));
  let controller = suppliedController, importedResult;
  const transferId = randomUUID();
  // beginSignIn 会等待此回调结束；失败时浏览器不会先收到“已连接”。
  async function onCredentials(credentials) {
    let result;
    if (importCredentials) result = await importCredentials(credentials, { transferId });
    else {
      if (!controller) {
        const legacyModel = () => { throw new Error('登录流程不调用业务模型'); }; legacyModel.models = () => ({});
        controller = await createModelController({ directory: config.directory, secretStore, legacyModel, config: config.chatgpt || {} });
      }
      result = await controller.handle('chatgpt_import', { credentials, transferId });
    }
    if (result?.ok !== true || typeof result.sharing !== 'boolean') throw new Error('ChatGPT 登录信息未能可靠导入');
    importedResult = result;
  }
  const flow = await startSignIn({ hostId, registration, onRegistration, onCredentials, requestPlanConsent, serveLaunchPage: true });
  try { await onWaiting({ stage: 'waiting', callbackPort: flow.callbackPort }); await flow.completion; }
  catch (error) { flow.cancel?.(); throw error; }
  if (!importedResult) throw new Error('ChatGPT 登录信息尚未导入');
  return { ok: true, stage: importedResult.sharing ? 'connected' : 'permission-required', sharing: importedResult.sharing, profile: importedResult.profile, models: importedResult.models };
}

// 常驻服务启用后，只通过独立管理员入口交换注册与凭据，任何错误都不回退本地运行时。
export async function serverConfiguredSignIn(config, options = {}) {
  if (!Object.hasOwn(config, 'adminRpcConfig')) return serverSignIn(config, options);
  if (typeof config.adminRpcConfig !== 'string' || !path.isAbsolute(config.adminRpcConfig)) throw new Error('服务器登录管理配置路径无效');
  const rpc = JSON.parse(await fs.readFile(config.adminRpcConfig, 'utf8'));
  if (new URL(rpc.url).pathname !== '/admin') throw new Error('服务器登录必须使用专用管理入口');
  const invoke = createRuntimeInvoker(rpc, { fetchImpl: options.fetchImpl || globalThis.fetch });
  const context = await invoke('login_context');
  if (context?.ok !== true) throw new Error('服务器登录管理上下文不可用');
  validateHostId(context.hostId);
  return serverSignIn(config, {
    ...options, secretStore: undefined, controller: undefined,
    hostId: context.hostId, registration: context.registration,
    onRegistration: async registration => {
      const saved = await invoke('registration_save', { registration });
      if (saved?.ok !== true) throw new Error('服务器注册信息未能保存');
    },
    importCredentials: (credentials, { transferId }) => invoke('credentials_import', { credentials, transferId }),
  });
}
// 管理员只指定已有服务配置；标准输出只含端口和脱敏结果，不输出授权URL或令牌。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(await fs.readFile(process.env.NAVI_V2_CONFIG || '', 'utf8'));
    process.stdout.write(`${JSON.stringify(await serverConfiguredSignIn(config, { requestPlanConsent: process.argv.includes('--plan-consent') }))}\n`);
  } catch (error) { process.stdout.write(`${JSON.stringify({ ok: false, stage: 'failed', error: error.name === 'ChatGPTError' ? error.message : '服务器登录未完成，请检查独立配置与授权状态' })}\n`); process.exitCode = 1; }
}
