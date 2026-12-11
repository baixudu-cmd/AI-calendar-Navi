// 模型网关和服务角色共用这份配置格式，各自只启用经验证的请求选项。
const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

// 这些值已用于 ChatGPT 模型配置，具体模型支持哪些值由上游判断。
export function validReasoningEffort(value) {
  return REASONING_EFFORTS.has(value);
}

// 只接收服务端为租户与会话生成的 SHA-256 摘要，不透传原始标识。
export function validPromptCacheKey(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// 只接受精确字段和普通对象，早发现拼写错误及非预期配置。
function hasOnlyFields(value, fields) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).every(key => fields.includes(key));
}

// 缺省时不启用额外参数，也不假定快速档和思考档支持相同选项。
export function validModelRequestOptions(value) {
  if (!hasOnlyFields(value, ['replyJsonObject', 'reasoningEffort', 'promptCacheKey'])) return false;
  if (value.replyJsonObject !== undefined && typeof value.replyJsonObject !== 'boolean') return false;
  if (value.promptCacheKey !== undefined && typeof value.promptCacheKey !== 'boolean') return false;
  const effort = value.reasoningEffort;
  return effort === undefined || hasOnlyFields(effort, ['fast', 'thinking']) &&
    Object.values(effort).every(validReasoningEffort);
}

// 自动档直到服务端路由后才有实际档位，提前指定其推理级别会绕过模型差异。
export function reasoningEffortForModel(model, efforts) {
  if (model === 'navi-fast') return efforts?.fast;
  if (model === 'navi-thinking') return efforts?.thinking;
  return undefined;
}
