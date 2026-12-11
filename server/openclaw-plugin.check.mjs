// 验证 OpenClaw 正式提供商包装器保留工具历史和回调，仅移除不兼容的生成默认值。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import plugin, { wrapNaviStream } from './openclaw-plugin/index.mjs';
import { registerCalendarTool, CALENDAR_TOOL_NAME } from './openclaw-plugin/calendar-tool.mjs';
test('通过正式接口登记提供商和可选业务工具，其他agent没有业务工具',()=>{let provider,factory,options;plugin.register({registerProvider:value=>{provider=value},registerTool:(value,opts)=>{factory=value;options=opts;},on(){}});assert.equal(provider.id,'navi-chatgpt');assert.deepEqual(provider.auth,[]);assert.equal(typeof provider.wrapStreamFn,'function');assert.equal(options.optional,true);assert.equal(factory({agentId:'admin'}),null);assert.equal(factory({agentId:'navi-calendar'}).name,CALENDAR_TOOL_NAME);});
test('最终请求保留模型、工具和结果，显式停止SDK自动重试',async()=>{const original={model:'navi-auto',max_completion_tokens:8192,temperature:0,messages:[{role:'tool',tool_call_id:'one',content:'OK'}],tools:[{name:'echo'}]};let received;const wrapped=wrapNaviStream({streamFn:async(model,context,options)=>{received={model,context,options,payload:await options.onPayload(original,model)};return 'stream';}});assert.equal(await wrapped({id:'navi-auto'},{messages:['fixture']},{onPayload:async p=>({...p,parallel_tool_calls:false})}),'stream');assert.equal(received.options.maxRetries,0);assert.equal(received.payload.max_completion_tokens,undefined);assert.equal(received.payload.temperature,undefined);assert.equal(received.payload.parallel_tool_calls,false);assert.deepEqual(received.payload.tools,original.tools);assert.deepEqual(received.payload.messages,original.messages);assert.equal(original.temperature,0);});

// 可信hook和固定业务服务均用内存替身，不读取环境中的真实密钥或调用实际日历。
function businessFixture({ prompt = '明天14点见陈先生，地址为世纪大道100号12楼。', env = {}, response, fail = false, diagnosticLog, sdkConversationPolicy } = {}) {
  const hooks = {}, requests = []; let factory;
  // 已安装SDK的registry注册层会拦下未获授权的非内置会话观察钩子。
  const api = { on: (name, handler) => { if (sdkConversationPolicy && ['llm_input', 'agent_end'].includes(name) && sdkConversationPolicy.allowConversationAccess !== true) return; hooks[name] = handler; }, registerTool: value => { factory = value; } };
  const secret = 'fixture-calendar-secret';
  registerCalendarTool(api, { env: { NAVI_CALENDAR_SHADOW_URL: 'http://127.0.0.1:37891/calendar-agent/shadow', NAVI_CALENDAR_SHADOW_SECRET: secret, ...env }, diagnosticLog, fetchImpl: async (url, init) => { requests.push({ url, init }); if (fail) throw new Error('private-network-error'); return Response.json(response || { ok: true, reply: '已整理当前日程请求', actionType: 'create_event', calendarChanged: true, privateDebug: secret }); } });
  const context = { agentId: 'navi-calendar', runId: 'run-one', sessionKey: 'session-key-one', sessionId: 'session-one' };
  // 运行时直接绑定原prompt；工具schema没有可让模型改写的text字段。
  function bind({ runId = context.runId, toolCallId = 'call-one', text = prompt, session = context, params = {} } = {}) {
    hooks.llm_input?.({ runId, sessionId: session.sessionId, prompt: text }, { ...session, runId });
    return hooks.before_tool_call({ toolName: CALENDAR_TOOL_NAME, runId, toolCallId, params }, { ...session, runId, toolCallId });
  }
  return { hooks, requests, context, secret, bind, tool: factory(context), factory };
}

test('业务工具只转发可信当前run原文到固定入口，不让模型提供命令或URL', async () => {
  const raw = '[微信原消息]\n明天14点见陈先生，地址为世纪大道100号12楼。';
  const f = businessFixture({ prompt: raw }); assert.equal(f.bind(), undefined);
  assert.deepEqual(f.tool.parameters, { type: 'object', properties: {}, additionalProperties: false });
  const result = await f.tool.execute('call-one', {}); assert.equal(f.requests.length, 1); assert.equal(f.requests[0].url, 'http://127.0.0.1:37891/calendar-agent/shadow');
  const payload = JSON.parse(f.requests[0].init.body); assert.equal(payload.text, raw); assert.equal(payload.secret, f.secret); assert.equal(payload.messageId, payload.requestId); assert.match(payload.messageId, /^oc_[a-f0-9]{48}$/); assert.equal(f.requests[0].init.redirect, 'error');
  assert(!JSON.stringify(result).includes(f.secret)); assert(!JSON.stringify(result).includes('privateDebug')); assert.equal(result.details.calendarChanged, true);
});

test('缺run缓存、超过原文上限或模型提供参数时拒绝，不能猜测最近消息', async () => {
  const f = businessFixture(); await assert.rejects(f.tool.execute('missing', {}), /无法确认/);
  assert.equal(f.bind({ text: '长'.repeat(2001) }).block, true); assert.equal(f.requests.length, 0);
  const second = businessFixture(); assert.equal(second.bind({ params: { text: '模型改写内容', url: 'http://evil', command: 'exec' } }).block, true);
  await assert.rejects(second.tool.execute('call-one', { secret: 'model-provided' }), /不接受/); assert.equal(second.requests.length, 0);
});

test('同一run重复和并行调用只提交一次，不自动重发业务请求', async () => {
  const f = businessFixture(); f.bind(); f.bind({ toolCallId: 'call-two' });
  const results = await Promise.all([f.tool.execute('call-one', {}), f.tool.execute('call-two', {}), f.tool.execute('call-one', {})]);
  assert.equal(f.requests.length, 1); assert.deepEqual(results[0], results[1]);
});

test('其他agent和不同session不能取得或使用当前业务绑定', async () => {
  const f = businessFixture(); assert.equal(f.factory({ agentId: 'operator' }), null); f.bind();
  const stranger = f.factory({ agentId: 'navi-calendar', sessionKey: 'different', sessionId: 'different' }); await assert.rejects(stranger.execute('call-one', {}), /无法确认/);
  const blocked = f.hooks.before_tool_call({ toolName: CALENDAR_TOOL_NAME, params: {}, runId: 'run-one', toolCallId: 'call-cross' }, { ...f.context, sessionId: 'different', sessionKey: 'different', toolCallId: 'call-cross' }); assert.equal(blocked.block, true); assert.equal(f.requests.length, 0);
});

test('固定入口配置不允许远端URL、其他路径或缺失鉴权', async () => {
  for (const env of [{ NAVI_CALENDAR_SHADOW_URL: 'https://example.com/calendar-agent/shadow' }, { NAVI_CALENDAR_SHADOW_URL: 'http://127.0.0.1:37891/admin' }, { NAVI_CALENDAR_SHADOW_URL: 'http://127.0.0.1:37891/calendar-agent/shadow?secret=x' }, { NAVI_CALENDAR_SHADOW_SECRET: '' }]) {
    const f = businessFixture({ env }); f.bind(); await assert.rejects(f.tool.execute('call-one', {}), /业务/); assert.equal(f.requests.length, 0);
  }
});

test('网络未知结果和业务诊断不泄露秘密，也不再次提交', async () => {
  const f = businessFixture({ fail: true }); f.bind(); await assert.rejects(f.tool.execute('call-one', {}), error => !error.message.includes('private-network-error')); await assert.rejects(f.tool.execute('call-one', {})); assert.equal(f.requests.length, 1);
  const g = businessFixture({ response: { ok: false, reply: 'schema guard_rejected Bearer private-token', calendarChanged: false } }); g.bind(); const result = await g.tool.execute('call-one', {}); assert(!JSON.stringify(result).includes('private-token')); assert(!JSON.stringify(result).includes('schema'));
});

test('run结束后清理绑定，不能在下一会话复用旧原文', async () => {
  const f = businessFixture(); f.bind(); f.hooks.agent_end({}, f.context); await assert.rejects(f.tool.execute('call-one', {}), /无法确认/); assert.equal(f.requests.length, 0);
});

test('诊断默认关闭，指定测试会话不会记录其他会话', async () => {
  for (const env of [{}, { NAVI_CALENDAR_DIAGNOSTIC_SESSION: 'other-session' }]) {
    const logs = []; const f = businessFixture({ env, diagnosticLog: line => logs.push(line) }); f.bind(); await f.tool.execute('call-one', {}); f.hooks.agent_end({}, f.context); assert.deepEqual(logs, []);
  }
});

test('诊断只输出测试会话元数据，记录缺少调用标识的首次拒绝条件', () => {
  const logs = [], prompt = '测试隐私原文，不要记录这句话';
  const f = businessFixture({ prompt, env: { NAVI_CALENDAR_DIAGNOSTIC_SESSION: 'session-one' }, diagnosticLog: line => logs.push(line) });
  f.hooks.llm_input({ runId: 'run-one', sessionId: 'session-one', prompt }, f.context);
  const result = f.hooks.before_tool_call({ toolName: CALENDAR_TOOL_NAME, runId: 'run-one', params: {} }, f.context); assert.equal(result.block, true);
  const records = logs.map(line => { assert(line.startsWith('[navi-calendar-diagnostic] ')); return JSON.parse(line.slice('[navi-calendar-diagnostic] '.length)); });
  assert.deepEqual(records.map(x => x.stage), ['factory', 'llm_input', 'before_tool_call']);
  const last = records.at(-1); assert.equal(last.rejected, 'missing_or_invalid_tool_call_id'); assert.equal(last.runCacheHit, true); assert.equal(last.sessionMatches, true); assert.equal(last.event.toolCallId.present, false); assert.match(last.event.runId.hash, /^[a-f0-9]{12}$/); assert.equal(records[1].prompt.length, prompt.length);
  const output = logs.join('\n'); for (const privateText of [prompt, f.secret, 'run-one', 'session-key-one', 'session-one']) assert(!output.includes(privateText)); assert.equal(f.requests.length, 0);
});

test('诊断标记会话不匹配和结果复用，日志故障不会放宽或阻止业务判断', async () => {
  const logs = []; const f = businessFixture({ env: { NAVI_CALENDAR_DIAGNOSTIC_SESSION: 'session-key-one' }, diagnosticLog: line => logs.push(JSON.parse(line.slice('[navi-calendar-diagnostic] '.length))) }); f.bind();
  const result = f.hooks.before_tool_call({ toolName: CALENDAR_TOOL_NAME, runId: 'run-one', toolCallId: 'cross', params: {} }, { ...f.context, sessionId: 'different' }); assert.equal(result.block, true); assert.equal(logs.at(-1).rejected, 'session_mismatch'); assert.equal(logs.at(-1).sessionKeyMatches, true); assert.equal(logs.at(-1).sessionIdMatches, false);
  await f.tool.execute('call-one', {}); await f.tool.execute('call-one', {}); assert.equal(logs.at(-1).reusedResult, true); assert.equal(f.requests.length, 1);
  const broken = businessFixture({ env: { NAVI_CALENDAR_DIAGNOSTIC_SESSION: 'session-one' }, diagnosticLog() { throw new Error('fixture-log-failure'); } }); assert.equal(broken.bind(), undefined); await broken.tool.execute('call-one', {}); assert.equal(broken.requests.length, 1);
});

test('插件声明hook启动意图，不申请提示词修改能力', () => {
  const manifest = JSON.parse(readFileSync(new URL('./openclaw-plugin/openclaw.plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.activation.onCapabilities, ['hook']); assert.equal(manifest.id, 'navi-chatgpt-runtime');
});

test('SDK未授予会话观察权限时原生工具仍拒绝，显式授权后使用同一严格绑定', async () => {
  for (const policy of [{}, { allowConversationAccess: false }]) {
    const f = businessFixture({ sdkConversationPolicy: policy }); assert.equal(f.hooks.llm_input, undefined); assert.equal(f.bind().block, true); await assert.rejects(f.tool.execute('call-one', {}), /无法确认/); assert.equal(f.requests.length, 0);
  }
  const f = businessFixture({ sdkConversationPolicy: { allowConversationAccess: true, allowPromptInjection: false } }); assert.equal(f.bind(), undefined); await f.tool.execute('call-one', {}); assert.equal(f.requests.length, 1);
});

test('授予插件会话访问权限后仍不缓存其他agent的原始请求', async () => {
  const logs = []; const f = businessFixture({ sdkConversationPolicy: { allowConversationAccess: true }, env: { NAVI_CALENDAR_DIAGNOSTIC_SESSION: 'session-one' }, diagnosticLog: line => logs.push(line) });
  const count = logs.length; f.hooks.llm_input({ runId: 'run-one', sessionId: 'session-one', prompt: '其他agent私有原文' }, { ...f.context, agentId: 'operator' }); assert.equal(logs.length, count);
  const blocked = f.hooks.before_tool_call({ toolName: CALENDAR_TOOL_NAME, runId: 'run-one', toolCallId: 'call-one', params: {} }, f.context); assert.equal(blocked.block, true); assert.equal(JSON.parse(logs.at(-1).slice('[navi-calendar-diagnostic] '.length)).rejected, 'run_cache_miss'); await assert.rejects(f.tool.execute('call-one', {}), /无法确认/); assert.equal(f.requests.length, 0);
});
