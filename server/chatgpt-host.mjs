// 管理独立工作区的模型授权与选择，保留原模型配置并明确切换，不自动改变计费路径。
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createChatGPTProvider } from './chatgpt/index.mjs';
import { chooseModelMode, visibleInvocation } from './model-policy.mjs';

// 每台服务器保存自己的主机身份；从桌面导入凭据不能覆盖它。
export async function ensureHostId(directory) {
  const filename = path.join(directory, 'chatgpt-host.json');
  try {
    const saved = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (typeof saved.hostId !== 'string' || !saved.hostId.startsWith('urn:uuid:')) throw new Error('ChatGPT 主机身份无效');
    return saved.hostId;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const hostId = `urn:uuid:${randomUUID()}`;
    try { await fs.writeFile(filename, JSON.stringify({ hostId }), { mode: 0o600, flag: 'wx' }); }
    catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; return ensureHostId(directory); }
    return hostId;
  }
}

// 统一模型入口供聊天与规划使用；只有用户授权的新通道被激活后才切换。
export async function createModelController({ directory, secretStore, legacyModel, providerFactory = createChatGPTProvider, fetch: fetchImpl = globalThis.fetch, config = {} }) {
  const hostId = await ensureHostId(directory);
  const provider = providerFactory({ secretStore, hostId, config, fetch: fetchImpl });
  let selection = await secretStore.get('navi-model-provider') || { provider: 'existing' };
  let current = await provider.status();
  // 通过闭包提供状态，避免渲染账户页时触发模型请求。
  async function refreshStatus() { current = await provider.status(); return { ...current, active: selection.provider === 'chatgpt', provider: selection.provider }; }
  let lastInvocation;
  // 只记录模型和路由结果，不写入消息、附件、账户或凭据；日志失败不能覆盖已完成回复。
  async function recordInvocation(value) {
    lastInvocation = { ...value };
    try { await fs.appendFile(path.join(directory, 'model-routing.ndjson'), JSON.stringify({ time: new Date().toISOString(), ...value }) + '\n', { encoding: 'utf8', mode: 0o600 }); }
    catch { console.error('Navi 无法保存模型路由记录'); }
  }
  // 模型标识仅取实际返回值或已配置名称，异常文本不能作为日志字段。
  function modelName(value) { return typeof value === 'string' && /^[A-Za-z0-9_./-]{1,128}$/.test(value) ? value : null; }
  // 每个业务请求只调用选中的通道一次，自动模式只在配置好的两档之间选择。
  async function invoke(messages, options = {}, protocolInput) {
    const route = chooseModelMode({ ...options, messages }, config.routing);
    const started = performance.now();
    const configured = selection.provider === 'chatgpt' ? current.models : legacyModel.models();
    const plannedModel = modelName(configured?.[route.selectedMode + 'Model'] || configured?.[route.selectedMode + 'Name']);
    try {
      const result = selection.provider === 'chatgpt'
        ? protocolInput ? await provider.completeProtocol({ ...protocolInput, mode: route.selectedMode }) : await provider.complete(messages, { ...options, mode: route.selectedMode })
        : await legacyModel(messages, { ...options, mode: route.selectedMode });
      await recordInvocation({ model: modelName(result?.model) || plannedModel, ...(modelName(result?.requestedModel) ? { requestedModel: result.requestedModel } : {}), requestedMode: route.requestedMode, selectedMode: route.selectedMode, reason: route.reason, elapsedMs: Math.round(performance.now() - started), success: true });
      return result;
    } catch (error) {
      const errorCode = typeof error.code === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(error.code) ? error.code : 'MODEL_ERROR';
      await recordInvocation({ model: plannedModel, requestedMode: route.requestedMode, selectedMode: route.selectedMode, reason: route.reason, elapsedMs: Math.round(performance.now() - started), success: false, errorCode });
      throw error;
    }
  }
  // 保持原文字模型接口，具体使用的模型信息通过 lastInvocation 交给业务回执。
  async function model(messages, options = {}) {
    const result = await invoke(messages, options);
    return selection.provider === 'chatgpt' ? result.text : result;
  }
  model.lastInvocation = () => visibleInvocation(lastInvocation);
  model.models = () => selection.provider === 'chatgpt' ? { ...current.models, provider: 'chatgpt' } : { ...legacyModel.models(), provider: 'existing' };
  return {
    model,
    status: refreshStatus,
    // 只有独立服务宿主接收凭据，业务模型和聊天记录都接触不到它。
    async handle(action, input = {}) {
      if (action === 'chatgpt_complete') {
        if (selection.provider !== 'chatgpt') throw new Error('服务器尚未完成 ChatGPT 套餐授权');
        const result = await invoke(input.messages, { mode: input.mode ?? 'auto', focus: input.focus, task: input.task, routingContext: input.routingContext }, input);
        return { ok: true, ...result, modelInvocation: model.lastInvocation() };
      }
      if (action === 'chatgpt_status') return { ok: true, ...await refreshStatus() };
      if (action === 'chatgpt_models') return { ok: true, catalog: await provider.listModels(), ...await refreshStatus() };
      if (action === 'chatgpt_import') {
        if (typeof input.transferId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.transferId)) throw new Error('授权转交编号无效');
        const previousTransfer = await secretStore.get('navi-chatgpt-transfer');
        if (previousTransfer?.id !== input.transferId) {
          await provider.importCredentials(input.credentials);
          await secretStore.set('navi-chatgpt-transfer', { id: input.transferId });
        }
        current = await provider.status();
        if (current.sharing) {
          await provider.listModels();
          selection = { provider: 'chatgpt' };
          await secretStore.set('navi-model-provider', selection);
        }
        return { ok: true, ...await refreshStatus() };
      }
      if (action === 'chatgpt_model_select') {
        await provider.configureModels(input);
        return { ok: true, ...await refreshStatus() };
      }
      throw new Error('不支持此模型连接操作');
    },
  };
}

// 身份和历史操作共用现有独立入口，生产微信服务不加载该模块。
export function attachModelController(runtime, controller) {
  return { async request(request) {
    try {
      if (typeof request?.action === 'string' && request.action.startsWith('chatgpt_')) return await controller.handle(request.action, request.input || {});
      const result = await runtime.request(request);
      if (request?.action === 'status') return { ...result, chatgpt: await controller.status() };
      return result;
    } catch (error) { return { ok: false, error: error.message, reply: error.message, ...(error.name === 'ChatGPTError' ? { errorCode: error.code, statusCode: error.status } : {}) }; }
  } };
}
