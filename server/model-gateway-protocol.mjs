// Chat Completions 与 Responses 的协议转换；保留客户端工具调用和结果，不执行工具、不补写丢失参数。
import { randomUUID } from 'node:crypto';
import { reasoningEffortForModel, validPromptCacheKey } from './model-request-options.mjs';
import { MAX_INLINE_IMAGE_CHARS } from './model-image-request.mjs';

// 可公开的协议错误只使用本模块定义的文案，不把模型和客户端原文放入响应。
export class GatewayError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// 限定普通JSON对象，避免数组或空值被当成定义对象。
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
// 拒绝未实现字段，防止调用方以为参数已生效。
function only(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new GatewayError(400, 'unsupported_parameter', '请求包含未支持的参数或格式');
}
// 检查标识和模型可见文本的实际类型。
function string(value, label = '内容', max = 1024 * 1024) {
  if (typeof value !== 'string' || value.length > max) throw new GatewayError(400, 'invalid_request', `${label}格式无效`);
  return value;
}
// 工具名称采用OpenAI函数命名范围，不能通过名称注入额外字段。
function name(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new GatewayError(400, 'invalid_tool', '工具名称无效');
  return value;
}
// 工具调用编号必须完整保留，后续结果仍使用同一个编号。
function callId(value) {
  if (typeof value !== 'string' || !value || value.length > 200 || /[\x00-\x1F\x7F]/.test(value)) throw new GatewayError(400, 'invalid_tool', '工具调用编号无效');
  return value;
}
// 文本和图像片段一一转换，音频、文件等未实现类型会明确拒绝。
function content(value, role) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || value.length > 200) throw new GatewayError(400, 'unsupported_content', '消息内容格式暂不支持');
  const parts = value.map(part => {
    if (!object(part)) throw new GatewayError(400, 'unsupported_content', '消息片段格式无效');
    if (part.type === 'text') { only(part, ['type', 'text']); return { type: 'input_text', text: string(part.text) }; }
    if (part.type === 'image_url' && ['user', 'tool'].includes(role)) {
      only(part, ['type', 'image_url']); only(part.image_url, ['url', 'detail']);
      const inline = typeof part.image_url.url === 'string' && part.image_url.url.startsWith('data:image/');
      const url = string(part.image_url.url, '图片地址', inline ? MAX_INLINE_IMAGE_CHARS : undefined);
      if (!/^https:\/\//i.test(url) && !/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+$/i.test(url)) throw new GatewayError(400, 'unsupported_content', '图片需要 HTTPS 地址或图片数据');
      const detail = part.image_url.detail;
      if (detail !== undefined && !['auto', 'low', 'high'].includes(detail)) throw new GatewayError(400, 'unsupported_content', '图片精度格式无效');
      return { type: 'input_image', image_url: url, ...(detail === undefined ? {} : { detail }) };
    }
    throw new GatewayError(400, 'unsupported_content', '这种消息片段暂不支持');
  });
  // Assistant历史中的纯文字保留原有顺序，Responses可直接接收字符串。
  if (role === 'assistant') return parts.map(part => part.text).join('');
  return parts;
}

// 逐条转换消息，system成为developer，工具消息保持独立的call_id。
function convertMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 2000) throw new GatewayError(400, 'invalid_messages', '消息列表无效');
  const result = [];
  for (const message of messages) {
    only(message, ['role', 'content', 'tool_calls', 'tool_call_id', 'refusal', 'name']);
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)) throw new GatewayError(400, 'unsupported_role', '消息角色暂不支持');
    if (message.refusal !== undefined && message.refusal !== null && message.role !== 'assistant') throw new GatewayError(400, 'invalid_messages', '拒绝说明只能属于助手历史');
    if (message.refusal !== undefined && message.refusal !== null) string(message.refusal, '拒绝说明');
    if (message.name !== undefined && message.role !== 'tool') throw new GatewayError(400, 'unsupported_parameter', '目前只接受工具结果中的名称元数据');
    if (message.role === 'tool') {
      // 旧客户端可能附带工具名称；Responses依靠call_id关联结果，不用名称改写关联编号。
      if (message.name !== undefined) name(message.name);
      if (message.tool_calls !== undefined) throw new GatewayError(400, 'invalid_tool', '工具结果不能携带新调用');
      result.push({ type: 'function_call_output', call_id: callId(message.tool_call_id), output: content(message.content, 'tool') });
      continue;
    }
    if (message.tool_call_id !== undefined || message.tool_calls !== undefined && message.role !== 'assistant') throw new GatewayError(400, 'invalid_tool', '工具调用只能由助手消息提供');
    const calls = message.tool_calls;
    if (calls !== undefined && (!Array.isArray(calls) || !calls.length || calls.length > 128)) throw new GatewayError(400, 'invalid_tool', '工具调用列表无效');
    if (message.content !== undefined && message.content !== null || message.refusal) {
      const convertedContent = message.content === undefined || message.content === null ? '' : content(message.content, message.role);
      result.push({ role: message.role === 'system' ? 'developer' : message.role, content: message.refusal ? [convertedContent, message.refusal].filter(Boolean).join('\n') : convertedContent });
    }
    else if (!calls) throw new GatewayError(400, 'invalid_messages', '消息缺少正文或工具调用');
    for (const call of calls || []) {
      only(call, ['id', 'type', 'function']); only(call.function, ['name', 'arguments']);
      if (call.type !== 'function') throw new GatewayError(400, 'unsupported_tool', '只支持函数工具调用');
      result.push({ type: 'function_call', call_id: callId(call.id), name: name(call.function.name), arguments: string(call.function.arguments, '工具参数') });
    }
  }
  return result;
}

// Chat的function工具定义变为Responses的同名函数，不扩展权限或丢弃schema。
function convertTools(tools) {
  if (!Array.isArray(tools) || tools.length > 128) throw new GatewayError(400, 'invalid_tools', '工具列表无效');
  const names = new Set();
  return tools.map(tool => {
    only(tool, ['type', 'function']); only(tool.function, ['name', 'description', 'parameters', 'strict']);
    if (tool.type !== 'function') throw new GatewayError(400, 'unsupported_tool', '只支持函数工具');
    const definition = { type: 'function', name: name(tool.function.name), parameters: { type: 'object', properties: {} } };
    if (names.has(definition.name)) throw new GatewayError(400, 'invalid_tools', '工具名称不能重复'); names.add(definition.name);
    if (tool.function.description !== undefined) definition.description = string(tool.function.description, '工具说明', 64000);
    if (tool.function.parameters !== undefined) { if (!object(tool.function.parameters)) throw new GatewayError(400, 'invalid_tools', '工具参数定义无效'); definition.parameters = tool.function.parameters; }
    if (tool.function.strict !== undefined) { if (tool.function.strict !== null && typeof tool.function.strict !== 'boolean') throw new GatewayError(400, 'invalid_tools', '工具严格模式无效'); definition.strict = tool.function.strict; }
    return definition;
  });
}

// 只接收能够真实传递或在网关实现的生成选项。
export function toResponses(request, requestOptions = {}) {
  const allowed = ['model', 'messages', 'stream', 'tools', 'tool_choice', 'parallel_tool_calls', 'stream_options', 'n', 'prompt_cache_key'];
  const effort = reasoningEffortForModel(request?.model, requestOptions.reasoningEffort);
  if (effort !== undefined) allowed.push('reasoning_effort');
  if (requestOptions.replyJsonObject === true) allowed.push('response_format');
  const refused = ['max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'store', 'reasoning_effort', 'response_format', 'stop', 'user', 'metadata', 'prompt_cache_retention']
    .filter(key => Object.hasOwn(request || {}, key) && !allowed.includes(key));
  if (refused.length) console.error(JSON.stringify({ event: 'gateway_unsupported_parameters', fields: refused }));
  only(request, allowed);
  if (!['navi-auto', 'navi-fast', 'navi-thinking'].includes(request.model)) throw new GatewayError(400, 'unsupported_model', '只能选择 navi-auto、navi-fast 或 navi-thinking');
  if (request.stream !== undefined && typeof request.stream !== 'boolean') throw new GatewayError(400, 'invalid_stream', '流式选项无效');
  if (request.n !== undefined && request.n !== 1) throw new GatewayError(400, 'unsupported_parameter', '每次只支持一个模型结果');
  const input = { messages: convertMessages(request.messages), mode: request.model === 'navi-auto' ? 'auto' : request.model === 'navi-thinking' ? 'thinking' : 'fast' };
  if (request.prompt_cache_key !== undefined) {
    if (!validPromptCacheKey(request.prompt_cache_key)) throw new GatewayError(400, 'invalid_cache_key', '模型缓存键格式无效');
    input.promptCacheKey = request.prompt_cache_key;
  }
  if (request.reasoning_effort !== undefined) {
    if (request.reasoning_effort !== effort) throw new GatewayError(400, 'unsupported_parameter', '当前模型档位未配置此推理级别');
    input.reasoningEffort = effort;
  }
  if (request.response_format !== undefined) {
    only(request.response_format, ['type']);
    if (request.response_format.type !== 'json_object' || request.tools !== undefined || request.tool_choice !== undefined || request.parallel_tool_calls !== undefined) {
      throw new GatewayError(400, 'unsupported_parameter', '只支持纯文字回复使用 JSON 对象格式');
    }
    input.responseFormat = 'json_object';
  }
  if (request.tools !== undefined) input.tools = convertTools(request.tools);
  if (request.tool_choice !== undefined) {
    if (typeof request.tool_choice === 'string' && ['auto', 'none', 'required'].includes(request.tool_choice)) input.toolChoice = request.tool_choice;
    else {
      only(request.tool_choice, ['type', 'function']); only(request.tool_choice.function, ['name']);
      if (request.tool_choice.type !== 'function') throw new GatewayError(400, 'unsupported_tool_choice', '工具选择格式无效');
      input.toolChoice = { type: 'function', name: name(request.tool_choice.function.name) };
      if (!input.tools?.some(tool => tool.name === input.toolChoice.name)) throw new GatewayError(400, 'invalid_tool_choice', '指定工具不在当前工具列表中');
    }
    if (input.toolChoice === 'required' && !input.tools?.length) throw new GatewayError(400, 'invalid_tool_choice', '当前没有可要求调用的工具');
  }
  if (request.parallel_tool_calls !== undefined) { if (typeof request.parallel_tool_calls !== 'boolean') throw new GatewayError(400, 'invalid_tool_choice', '并行工具选项无效'); input.parallelToolCalls = request.parallel_tool_calls; }
  let includeUsage = false;
  if (request.stream_options !== undefined) {
    only(request.stream_options, ['include_usage']);
    if (request.stream !== true || typeof request.stream_options.include_usage !== 'boolean') throw new GatewayError(400, 'unsupported_parameter', '流式统计选项无效');
    includeUsage = request.stream_options.include_usage;
  }
  return { input, model: request.model, stream: request.stream === true, includeUsage };
}

// 上游计数只在完整且有效时转换，不伪造缺失的token用量。
function usageFrom(value) {
  if (!value) return undefined;
  const prompt = value.input_tokens ?? value.prompt_tokens, completion = value.output_tokens ?? value.completion_tokens;
  if (![prompt, completion].every(number => Number.isSafeInteger(number) && number >= 0)) return undefined;
  const total = value.total_tokens ?? prompt + completion;
  if (!Number.isSafeInteger(total) || total < 0) return undefined;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total, ...(value.input_tokens_details?.cached_tokens !== undefined ? { prompt_tokens_details: { cached_tokens: value.input_tokens_details.cached_tokens } } : {}), ...(value.output_tokens_details?.reasoning_tokens !== undefined ? { completion_tokens_details: { reasoning_tokens: value.output_tokens_details.reasoning_tokens } } : {}) };
}

// Responses输出转换成Chat消息，函数参数字符串和call_id完整保留。
export function toCompletion(upstream, model, request = {}) {
  const bad = () => { throw new GatewayError(502, 'upstream_protocol_error', '模型返回的格式暂时无法处理'); };
  if (!object(upstream) || upstream.ok === false || upstream.output !== undefined && !Array.isArray(upstream.output)) bad();
  const texts = [], refusals = [], toolCalls = [];
  for (const item of upstream.output || []) {
    if (!object(item)) bad();
    if (item.type === 'reasoning') continue;
    if (item.type === 'function_call') {
      if (typeof item.call_id !== 'string' || !item.call_id || typeof item.name !== 'string' || !item.name || typeof item.arguments !== 'string') bad();
      toolCalls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    } else if (item.type === 'message') {
      if (item.role !== 'assistant' || !Array.isArray(item.content)) bad();
      for (const part of item.content) {
        if (!object(part)) bad();
        if (part.type === 'output_text' && typeof part.text === 'string') texts.push(part.text);
        else if (part.type === 'refusal' && typeof part.refusal === 'string') refusals.push(part.refusal);
        else bad();
      }
    } else bad();
  }
  // 上游的工具调用也必须服从本次请求授权，不能靠模型自报工具名称扩权。
  const allowed = new Set((request.tools || []).map(tool => tool.name));
  if (toolCalls.some(call => !allowed.has(call.function.name)) || toolCalls.length && request.toolChoice === 'none' || request.parallelToolCalls === false && toolCalls.length > 1 || new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) bad();
  if (request.toolChoice && typeof request.toolChoice === 'object' && (toolCalls.length !== 1 || toolCalls[0].function.name !== request.toolChoice.name) || request.toolChoice === 'required' && !toolCalls.length) bad();
  for (const call of toolCalls) { try { if (!object(JSON.parse(call.function.arguments))) bad(); } catch { bad(); } }
  const fallback = upstream.text;
  if (fallback !== undefined && typeof fallback !== 'string') bad();
  const body = texts.length ? texts.join('\n') : fallback || '';
  if (!body && !toolCalls.length && !refusals.length) bad();
  const message = { role: 'assistant', content: body || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}), ...(refusals.length ? { refusal: refusals.join('\n') } : {}) };
  return { id: typeof upstream.responseId === 'string' && upstream.responseId ? upstream.responseId : `chatcmpl-${randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop', logprobs: null }], ...(usageFrom(upstream.usage) ? { usage: usageFrom(upstream.usage) } : {}) };
}

// 一次完成后发送合法SSE分块；工具调用不会被压成普通文字或遗漏终止消息。
export function completionEvents(completion, includeUsage = false) {
  const choice = completion.choices[0], message = choice.message;
  const base = { id: completion.id, object: 'chat.completion.chunk', created: completion.created, model: completion.model };
  const chunk = (delta, finish = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }] });
  const events = [chunk({ role: 'assistant', content: '' })];
  if (message.content) events.push(chunk({ content: message.content }));
  if (message.refusal) events.push(chunk({ refusal: message.refusal }));
  if (message.tool_calls) events.push(chunk({ tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) }));
  events.push(chunk({}, choice.finish_reason));
  if (includeUsage) events.push({ ...base, choices: [], usage: completion.usage || null });
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
}
