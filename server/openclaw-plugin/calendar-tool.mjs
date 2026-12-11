// 为navi-calendar提供零参数业务工具；当前用户原文只取可信运行时hook，不接受模型提供文本、地址或命令。
import { createHash } from 'node:crypto';

export const CALENDAR_TOOL_NAME = 'navi_calendar_request';
const AGENT_ID = 'navi-calendar';
const MAX_PROMPT = 2000;
const MAX_RUNS = 128;
const TTL_MS = 10 * 60 * 1000;

// 标识来自运行时；缺失和不一致时拒绝绑定，不能猜测最近消息。
function identifier(value) { return typeof value === 'string' && value.length > 0 && value.length <= 240 && !/[\x00-\x1F\x7F]/.test(value) ? value : null; }
// 诊断只处理显式测试会话，标识只输出摘要，原文和参数值始终不进入日志。
function createDiagnostics(env, write) {
  const session = identifier(env.NAVI_CALENDAR_DIAGNOSTIC_SESSION);
  // 固定字段描述可以区分缺失与无效标识，不输出原值。
  const field = value => ({ present: value !== undefined && value !== null, type: typeof value, length: typeof value === 'string' ? value.length : null, ...(identifier(value) ? { hash: createHash('sha256').update(value).digest('hex').slice(0, 12) } : {}) });
  // 每个记录只包含允许的运行元数据；日志异常不能改变工具执行结果。
  return (stage, event, context, entry, details = {}) => {
    if (!session || context.agentId !== AGENT_ID || ![context.sessionId, context.sessionKey, event.sessionId, entry?.sessionId, entry?.sessionKey].includes(session)) return;
    const fields = source => Object.fromEntries(['runId', 'sessionId', 'sessionKey', 'toolCallId'].map(key => [key, field(source[key])]));
    try { write('[navi-calendar-diagnostic] ' + JSON.stringify({ stage, event: fields(event), context: fields(context), agentMatches: context.agentId === AGENT_ID, prompt: { type: typeof event.prompt, length: typeof event.prompt === 'string' ? event.prompt.length : null }, params: { type: typeof event.params, isArray: Array.isArray(event.params), keyCount: event.params && typeof event.params === 'object' ? Object.keys(event.params).length : null }, ...details })); } catch {}
  };
}
// 同一会话的运行身份必须吻合，至少存在一个稳定会话标识。
function sameSession(left, right) {
  if (left.sessionKey && right.sessionKey && left.sessionKey !== right.sessionKey) return false;
  if (left.sessionId && right.sessionId && left.sessionId !== right.sessionId) return false;
  return Boolean(left.sessionKey && right.sessionKey || left.sessionId && right.sessionId);
}
// 端点只能来自管理员环境，且只能指向固定回环业务路径。
function configuration(env) {
  let url;
  try { url = new URL(env.NAVI_CALENDAR_SHADOW_URL || ''); } catch { throw new Error('Navi业务入口尚未配置，请联系管理员。'); }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/calendar-agent/shadow' || url.username || url.password || url.search || url.hash) throw new Error('Navi业务入口配置无效，请联系管理员。');
  const secret = env.NAVI_CALENDAR_SHADOW_SECRET;
  if (typeof secret !== 'string' || !secret || secret.length > 8192) throw new Error('Navi业务授权尚未配置，请联系管理员。');
  return { url: url.href, secret };
}
// 只保留业务事实；网络诊断和鉴权内容不能成为模型的工具结果。
function publicResult(value, secret, requestId) {
  if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean' || typeof value.reply !== 'string' || value.reply.length > 12000) throw new Error('Navi业务结果未能确认，请核对日历后再决定是否重新提交。');
  const reply = value.reply.split(secret).join('[已隐藏]');
  const safeReply = /schema|guard_rejected|Bearer\s|access[_-]?token|refresh[_-]?token|api[_-]?key|\/opt\/|\/etc\//i.test(reply) ? 'Navi没有完成这次业务请求，请核对日程和待办后再提交。' : reply;
  return { ok: value.ok, reply: safeReply, requestId, calendarChanged: value.calendarChanged === true, ...(typeof value.actionType === 'string' && /^[a-z_]{1,80}$/.test(value.actionType) ? { actionType: value.actionType } : {}) };
}
// 读取有限JSON结果，不把异常响应正文留在错误消息或日志。
async function responseJson(response) {
  if (!response.ok) throw new Error('Navi业务入口暂时不可用，本次结果尚未确认，请勿重复提交。');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Navi业务入口没有返回可核对的结果。');
  let size = 0; const parts = [];
  try { for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.byteLength; if (size > 256 * 1024) throw new Error('limit'); parts.push(Buffer.from(item.value)); } return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new Error('Navi业务入口没有返回可核对的结果，请勿重复提交。'); }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// 正式SDK依据registerTool(factory)和before_tool_call提供的可信runId/toolCallId建立一次性绑定。
export function registerCalendarTool(api, { env = process.env, fetchImpl = globalThis.fetch, now = Date.now, diagnosticLog = line => console.error(line) } = {}) {
  if (typeof api.registerTool !== 'function' || typeof api.on !== 'function') throw new Error('OpenClaw缺少Navi业务工具所需的正式接口');
  const runs = new Map(), calls = new Map();
  const diagnose = createDiagnostics(env, diagnosticLog);
  // 只清理过期的有限内存；不读取业务文件，也不取消已经开始的写入。
  function removeRun(runId) { runs.delete(runId); for (const [id, binding] of calls) if (binding.runId === runId) calls.delete(id); }
  // hook同步记录，确保fire-and-forget调用不会在异步等待后覆盖其他请求。
  api.on('llm_input', (event, context) => {
    if (context.agentId !== AGENT_ID) return;
    const runId = identifier(event.runId);
    const reject = reason => diagnose('llm_input', event, context, runs.get(runId), { rejected: reason, runCacheHit: runs.has(runId), runCount: runs.size, callCount: calls.size });
    if (!runId) return reject('missing_or_invalid_run_id');
    if (context.runId && context.runId !== runId) return reject('run_id_mismatch');
    for (const [id, record] of runs) if (now() - record.createdAt > TTL_MS && !record.started) removeRun(id);
    const session = { sessionKey: identifier(context.sessionKey), sessionId: identifier(event.sessionId || context.sessionId) };
    if (!session.sessionKey && !session.sessionId) return reject('missing_session_identity');
    const old = runs.get(runId);
    if (old) { if (old.prompt !== event.prompt || !sameSession(old, session)) old.blocked = true; diagnose('llm_input', event, context, old, { runCacheHit: true, promptMatches: old.prompt === event.prompt, sessionMatches: sameSession(old, session), rejected: old.blocked ? 'existing_run_blocked' : null }); return; }
    if (runs.size >= MAX_RUNS) return reject('run_cache_full');
    const prompt = typeof event.prompt === 'string' ? event.prompt : '';
    runs.set(runId, { ...session, runId, prompt, blocked: !prompt.trim() || prompt.length > MAX_PROMPT, createdAt: now(), started: false });
    diagnose('llm_input', event, context, runs.get(runId), { runCacheHit: false, runCount: runs.size, callCount: calls.size, rejected: !prompt.trim() ? 'missing_prompt' : prompt.length > MAX_PROMPT ? 'prompt_too_long' : null });
  });
  // 模型不能在参数中指定原文、URL、路径或密钥；缺少可信绑定时不执行。
  api.on('before_tool_call', (event, context) => {
    if (context.agentId !== AGENT_ID || event.toolName !== CALENDAR_TOOL_NAME) return;
    const runId = identifier(event.runId || context.runId), callId = identifier(event.toolCallId || context.toolCallId);
    const entry = runs.get(runId);
    const metadata = () => ({ runCacheHit: !!entry, callCacheHit: calls.has(callId), runCount: runs.size, callCount: calls.size, sessionMatches: entry ? sameSession(entry, context) : null, sessionKeyMatches: entry?.sessionKey && context.sessionKey ? entry.sessionKey === context.sessionKey : null, sessionIdMatches: entry?.sessionId && context.sessionId ? entry.sessionId === context.sessionId : null });
    const block = reason => { diagnose('before_tool_call', event, context, entry, { ...metadata(), rejected: reason }); return { block: true, blockReason: '无法确认当前原始日程请求，或请求超过2000字；Navi没有提交业务操作。' }; };
    if (!event.params || typeof event.params !== 'object' || Array.isArray(event.params) || Object.keys(event.params).length) return block('nonempty_or_invalid_params');
    if (!runId) return block('missing_or_invalid_run_id');
    if (!callId) return block('missing_or_invalid_tool_call_id');
    if (event.runId && context.runId && event.runId !== context.runId) return block('run_id_mismatch');
    if (event.toolCallId && context.toolCallId && event.toolCallId !== context.toolCallId) return block('tool_call_id_mismatch');
    if (!entry) return block('run_cache_miss');
    if (entry.blocked) return block('run_blocked');
    if (now() - entry.createdAt > TTL_MS) return block('run_expired');
    if (!sameSession(entry, context)) return block('session_mismatch');
    const old = calls.get(callId);
    if (old && old.runId !== runId) return block('tool_call_bound_to_other_run');
    calls.set(callId, entry);
    diagnose('before_tool_call', event, context, entry, { ...metadata(), rejected: null });
  });
  api.on('agent_end', (_event, context) => { if (context.agentId === AGENT_ID && context.runId) { diagnose('agent_end', {}, context, runs.get(context.runId), { runCacheHit: runs.has(context.runId) }); removeRun(context.runId); } });
  api.registerTool(context => {
    if (context.agentId !== AGENT_ID) return null;
    diagnose('factory', {}, context);
    return {
      name: CALENDAR_TOOL_NAME,
      label: 'Navi日历业务',
      description: '处理本轮已经收到的原始日历、待办、提醒或一天规划请求。无需任何参数，不传文本、命令、URL、路径或鉴权；工具会原样使用当前用户请求。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      executionMode: 'sequential',
      // 同一运行只向固定业务服务提交一次，重复工具调用复用结果或原失败，不自动重发。
      async execute(toolCallId, params, signal) {
        const entry = calls.get(toolCallId);
        const event = { toolCallId, params };
        const rejected = !params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length ? 'nonempty_or_invalid_params' : !entry ? 'call_cache_miss' : entry.blocked ? 'run_blocked' : !sameSession(entry, context) ? 'session_mismatch' : null;
        diagnose('execute', event, context, entry, { callCacheHit: !!entry, runCacheHit: entry ? runs.has(entry.runId) : false, sessionMatches: entry ? sameSession(entry, context) : null, reusedResult: !!entry?.promise, rejected });
        if (rejected === 'nonempty_or_invalid_params') throw new Error('Navi业务工具不接受任何参数。');
        if (rejected) throw new Error('无法确认当前原始日程请求，Navi没有提交业务操作。');
        if (!entry.promise) {
          entry.started = true;
          entry.promise = (async () => {
            const { url, secret } = configuration(env);
            const requestId = 'oc_' + createHash('sha256').update(JSON.stringify([AGENT_ID, entry.sessionKey, entry.sessionId, entry.runId])).digest('hex').slice(0, 48);
            let response;
            try { response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: entry.prompt, secret, requestId, messageId: requestId }), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000) }); }
            catch { throw new Error('Navi业务请求未取得确认，请先核对日历和待办，不要重复提交。'); }
            const result = publicResult(await responseJson(response), secret, requestId);
            return { content: [{ type: 'text', text: result.reply }], details: result };
          })();
        }
        return structuredClone(await entry.promise);
      },
    };
  }, { name: CALENDAR_TOOL_NAME, optional: true });
}
