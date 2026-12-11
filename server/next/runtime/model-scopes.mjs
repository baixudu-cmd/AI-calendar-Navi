// 模型来源由宿主明确分配，个人许可与凭据分开；每次调用重查撤权和来源变更。
import { readHostFile, validModelSourceId } from './config.mjs';
import { normalizeScope, scopeKey } from '../persistence/shared.mjs';

// 固定错误不携带私有路径、配置正文或底层解析异常。
function invalid() { throw Object.assign(Error('模型账户分配配置无效'), { code: 'INVALID_MODEL_GRANTS' }); }
// 未分配、已撤回和未知来源都不回退到服务器默认模型。
function denied() { throw Object.assign(Error('此用户尚未分配可用的模型账户'), { code: 'MODEL_ACCOUNT_REQUIRED' }); }
// 授权配置采用闭合字段，拒绝任何来源之外的附加数据。
function fields(value, allowed) { if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) invalid(); }

// 校验全部成员的授权，而非只过滤当前个人；错误配置不能在后续调用绕过检查。
function grants(value, sources) {
  fields(value, ['version', 'grants']);
  if (value.version !== 1 || !Array.isArray(value.grants) || value.grants.length > 10000) invalid();
  const seen = new Set();
  for (const row of value.grants) {
    fields(row, ['tenantId', 'userId', 'enabled', 'sourceId', 'decisionMode']);
    let key; try { key = scopeKey(row); } catch { invalid(); }
    if (typeof row.enabled !== 'boolean' || seen.has(key) || row.sourceId !== undefined && (!validModelSourceId(row.sourceId) || !sources.has(row.sourceId))) invalid();
    if (row.decisionMode !== undefined && !['fast', 'thinking'].includes(row.decisionMode)) invalid();
    seen.add(key);
  }
  return value.grants;
}

// 来源加载只由宿主回调执行；旧接口与没有sourceId的旧授权继续调用原完成器。
export function createModelScopeRouter({ grantsFile, complete, sourceIds = [], completeForSource, requestOptionsForSource = () => undefined }) {
  if (!Array.isArray(sourceIds) || sourceIds.some(id => !validModelSourceId(id)) || new Set(sourceIds).size !== sourceIds.length || sourceIds.length > 1000) invalid();
  const sources = new Set(sourceIds);
  // 每次读取都检查整份配置；文件错误不能把路径带入业务回执。
  async function assignment(scope) {
    if (!grantsFile) denied();
    let rows;
    try { rows = grants(JSON.parse(await readHostFile(grantsFile, { privateFile: true })), sources); }
    catch { invalid(); }
    const row = rows.find(item => item.tenantId === scope.tenantId && item.userId === scope.userId);
    if (!row || !row.enabled) denied();
    if (row.sourceId !== undefined && typeof completeForSource !== 'function' || row.sourceId === undefined && typeof complete !== 'function') denied();
    return row;
  }
  return async rawScope => {
    const scope = normalizeScope(rawScope);
    const initial = await assignment(scope);
    // 已启动的轮次不能把旧来源专用选项提交给刚换绑的账户。
    const assertRequestSource = (sourceId, payload) => {
      if (sourceId !== initial.sourceId && (payload?.reasoning_effort !== undefined || payload?.response_format !== undefined || payload?.prompt_cache_key !== undefined)) denied();
    };
    const authorized = async (...args) => {
      const selected = await assignment(scope);
      assertRequestSource(selected.sourceId, args[0]);
      let target;
      if (selected.sourceId === undefined) return complete(...args);
      else {
        try { target = await completeForSource(selected.sourceId); }
        catch { throw Object.assign(Error('模型来源暂时不可用'), { code: 'MODEL_SOURCE_UNAVAILABLE' }); }
        if (typeof target !== 'function') throw Object.assign(Error('模型来源暂时不可用'), { code: 'MODEL_SOURCE_UNAVAILABLE' });
      }
      // 异步加载凭据时也可能撤权，提交请求前再次核对，不调用旧来源。
      const latest = await assignment(scope); if (latest.sourceId !== selected.sourceId) denied();
      return target(...args);
    };
    // 共享来源计量先冻结来源；原调用形式保持不变，不增加旧路径的读取次数。
    authorized.prepare=async()=>{
      const selected=await assignment(scope),source=selected.sourceId===undefined?{kind:'default'}:{kind:'named',id:selected.sourceId};
      let target=complete;
      if(selected.sourceId!==undefined){try{target=await completeForSource(selected.sourceId);}catch{throw Object.assign(Error('模型来源暂时不可用'),{code:'MODEL_SOURCE_UNAVAILABLE'});}}
      if(typeof target!=='function')throw Object.assign(Error('模型来源暂时不可用'),{code:'MODEL_SOURCE_UNAVAILABLE'});
      // 换绑和撤权只会取消已冻结调用，不能把旧费用迁移到新来源。
      const assertCurrent=async()=>{const latest=await assignment(scope);if(latest.sourceId!==selected.sourceId)denied();};
      await assertCurrent();
      return {source,assertCurrent,complete:async(...args)=>{await assertCurrent();assertRequestSource(selected.sourceId,args[0]);return target(...args);}};
    };
    authorized.decisionMode = initial.decisionMode;
    authorized.modelRequest = requestOptionsForSource(initial.sourceId);
    return authorized;
  };
}
