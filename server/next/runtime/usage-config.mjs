// 宿主私有用量配置按请求重新读取；额度策略不发放模型账户授权。
import path from 'node:path';
import { readHostFile } from './config.mjs';
import { normalizeScope, scopeKey } from '../persistence/shared.mjs';
import { sourcePolicy, modelSourceRef } from '../product/source-contracts.mjs';
import { UsageError, usageWindow, modelName, estimateCost } from '../product/usage-contracts.mjs';

const POLICY_FIELDS = ['tenantId', 'userId', 'enabled', 'period', 'timezone', 'tokenLimit', 'callLimit', 'maxConcurrentCalls', 'reservationTokens'];
const PRICE_FIELDS = ['currency', 'inputMicrosPerMillionTokens', 'outputMicrosPerMillionTokens', 'cachedInputMicrosPerMillionTokens'];

// 错误提示不包含配置值、私有文件路径或原始解析异常。
function invalid() { throw new UsageError('INVALID_USAGE_CONFIG', '模型用量配置无效。'); }

// 配置字段必须闭合，拼错配置不能悄悄使用默认值。
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) invalid();
}

// 一项个人策略不能和其他配置重复，也不能省略宿主明确设置的正数预留。
function validatePolicy(value, seen) {
  fields(value, POLICY_FIELDS);
  const scope = normalizeScope(value), key = scopeKey(scope);
  if (seen.has(key) || typeof value.enabled !== 'boolean' || !Number.isSafeInteger(value.reservationTokens) || value.reservationTokens < 1) invalid();
  seen.add(key);
  usageWindow({ ...value, enabled: true }, 0);
  return value;
}

// 只验证配置单价的含义，不为没有配置的模型补造价格。
function validatePrices(prices) {
  if (prices === undefined) return {};
  if (!prices || typeof prices !== 'object' || Array.isArray(prices) || ![Object.prototype, null].includes(Object.getPrototypeOf(prices)) || Object.keys(prices).length > 1000) invalid();
  for (const [model, price] of Object.entries(prices)) {
    modelName(model); fields(price, PRICE_FIELDS);
    estimateCost({ inputTokens: 1, outputTokens: 1, cachedInputTokens: 1, totalTokens: 2 }, price);
  }
  return prices;
}

// 每个端口独立重读私有文件，排队后撤销策略也会立即生效。
export function createUsageConfigSource(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || /[\x00-\x1f\x7f]/.test(filename)) invalid();

  // 整份配置先通过验证，错误信息只保留固定分类。
  async function load() {
    let text;
    try { text = await readHostFile(filename, { privateFile: true }); }
    catch { throw new UsageError('USAGE_CONFIG_UNAVAILABLE', '无法读取模型用量配置。'); }
    try {
      const config = JSON.parse(text);
      fields(config, ['version', 'policies', 'prices', 'sourcePolicies']);
      if (config.version !== 1 || !Array.isArray(config.policies) || config.policies.length > 10000) invalid();
      const seen = new Set(); config.policies.forEach(value => validatePolicy(value, seen));
      const sourcePolicies=config.sourcePolicies===undefined?[]:config.sourcePolicies;
      if(!Array.isArray(sourcePolicies)||sourcePolicies.length>1000)invalid();
      const sourceIds=new Set();for(const entry of sourcePolicies){sourcePolicy(entry);const id=JSON.stringify(modelSourceRef(entry.source));if(sourceIds.has(id))invalid();sourceIds.add(id);}
      return { policies: config.policies, prices: validatePrices(config.prices), sourcePolicies };
    } catch { invalid(); }
  }

  // 缺少个人配置时明确禁用；UTC只用于尚无个人配置的空统计窗口。
  async function policyFor(scope) {
    scope = normalizeScope(scope);
    const config = await load(), value = config.policies.find(item => item.tenantId === scope.tenantId && item.userId === scope.userId);
    if (!value) return { enabled: false, period: 'day', timezone: 'UTC' };
    return Object.fromEntries(Object.entries(value).filter(([key]) => !['tenantId', 'userId', 'reservationTokens'].includes(key)));
  }

  // 模型键采用准确匹配，未知模型保持未知费用。
  async function priceFor(model) {
    modelName(model);
    const config = await load();
    return Object.hasOwn(config.prices, model) ? config.prices[model] : null;
  }

  // 固定预留来自宿主配置，不解析聊天正文，也不宣称它等于真实token数。
  async function reserveTokensFor(scope, _payload) {
    scope = normalizeScope(scope);
    const config = await load(), value = config.policies.find(item => item.tenantId === scope.tenantId && item.userId === scope.userId);
    if (!value || !value.enabled) throw new UsageError('USAGE_NOT_ENABLED', '此用户尚未开通模型用量。');
    return value.reservationTokens;
  }

  // 启用来源层需要宿主显式提供来源策略，空列表继续原个人计量路径。
  async function hasSourcePolicies(){return (await load()).sourcePolicies.length>0;}
  // 排队与领取时重新读取来源策略，撤销来源不会沿用已排队的旧限额。
  async function policyForSource(source){const id=JSON.stringify(modelSourceRef(source)),config=await load();return config.sourcePolicies.find(item=>JSON.stringify(modelSourceRef(item.source))===id)||null;}
  return { policyFor, priceFor, reserveTokensFor, hasSourcePolicies, policyForSource };
}
