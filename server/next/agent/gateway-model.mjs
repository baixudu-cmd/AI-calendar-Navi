// 使用SDK官方Chat适配器连接既有服务器网关；授权与模型轮换仍由原宿主管理。
import { OpenAIChatCompletionsModel } from '@openai/agents';
import { reasoningEffortForModel, validModelRequestOptions, validReasoningEffort } from '../../model-request-options.mjs';

const ALLOWED = new Set(['model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'stream', 'stream_options', 'n']);

// 显式移除网关不支持的SDK默认字段，不丢失工具定义、参数或结果。
export function gatewayPayload(value) {
  const output = Object.fromEntries(Object.entries(value).filter(([key, item]) => ALLOWED.has(key) && item !== undefined));
  output.stream = false;
  if (!Array.isArray(output.messages) || !output.messages.length) throw Error('模型请求缺少会话');
  return output;
}

// 快模型明确返回服务故障时，允许在本轮预算内换档一次；不会自动重发失败的业务动作。
export function createGatewayModel({ complete, model = 'navi-auto', fallbackModel, maxCalls = 6, signal, reasoningEffort, onCall = () => {} }) {
  if (typeof complete !== 'function') throw Error('缺少服务器模型接口');
  if (!validModelRequestOptions({ reasoningEffort })) throw Error('模型推理级别配置无效');
  let calls = 0, activeModel = model;
  // 每次推理单独计入调用预算和耗时，不等到写日历后才尝试恢复。
  async function infer(payload, signal) {
    if (++calls > maxCalls) throw Object.assign(Error('本轮模型调用已达到预算'), { code: 'MODEL_BUDGET' });
    const started = performance.now();
    try {
      const effort = reasoningEffortForModel(activeModel, reasoningEffort);
      const result = await complete({ ...payload, model: activeModel, ...(effort === undefined ? {} : { reasoning_effort: effort }) }, { signal });
      if (!result?.choices?.[0]?.message) throw Error('模型返回缺少消息');
      onCall({ ok: true, elapsedMs: performance.now() - started, model: result.actualModel || result.model || activeModel });
      return result;
    } catch (error) { onCall({ ok: false, elapsedMs: performance.now() - started, code: error.code || 'MODEL_FAILED' }); throw error; }
  }
  const client = { baseURL: 'navi-server-gateway', chat: { completions: { async create(raw, options = {}) {
    const payload = gatewayPayload(raw), requestSignal = options.signal || signal, started = performance.now();
    try { return await infer(payload, requestSignal); }
    catch (error) {
      if (!fallbackModel || activeModel === fallbackModel || calls >= maxCalls || requestSignal?.aborted ||
          performance.now() - started > 6000 || !['MODEL_HTTP_502', 'MODEL_HTTP_503', 'MODEL_HTTP_504'].includes(error.code)) throw error;
      activeModel = fallbackModel;
      return infer(payload, requestSignal);
    }
  } } } };
  const selected = new OpenAIChatCompletionsModel(client, model);
  // 快速判断交回完整模型时沿用同一计数和超时预算。
  return { model: selected, calls: () => calls, useFallback: () => { if (fallbackModel) activeModel = fallbackModel; } };
}

// 业务分析与回复仍使用原来的事实校验器，只替换网络传输。
export function textTransport(complete, { responseFormat, reasoningEffort } = {}) {
  if (responseFormat !== undefined && responseFormat !== 'json_object') throw Error('模型回复格式无效');
  if (reasoningEffort !== undefined && !validReasoningEffort(reasoningEffort)) throw Error('模型推理级别配置无效');
  return async ({ model, messages }) => {
    const result = await complete({
      model, messages, stream: false,
      ...(responseFormat === undefined ? {} : { response_format: { type: responseFormat } }),
      ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
    });
    const content = result?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw Error('模型未返回业务文字');
    return { content };
  };
}
