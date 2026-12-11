// 回环模型网关契约检查：模拟上游和子进程，不使用真实模型、账户或生产服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createModelGateway, createStdioInvoker } from './model-gateway.mjs';
import { toResponses, toCompletion } from './model-gateway-protocol.mjs';

const TOKEN = 'navi-test-access-token-0123456789';
// 每项HTTP检查使用随机回环端口，并在检查后停止自身服务。
async function gateway(t, invoke, host = '127.0.0.1', requestOptions) {
  const server = createModelGateway({ host, port: 0, token: TOKEN, invoke, requestOptions });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }));
  const url = `http://${host === '::1' ? '[::1]' : host}:${server.address().port}`;
  const request = (route, body, token = TOKEN) => fetch(url + route, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { server, url, request };
}
// 生成文本Responses结果，统计信息使用官方字段。
function textOutput(value = '你好') { return { ok: true, responseId: 'resp-one', model: 'upstream-model', text: value, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }], usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } }; }
// 工具定义保留客户端schema和严格模式。
function toolDefinition() { return { type: 'function', function: { name: 'read_calendar', description: '读取日历', parameters: { type: 'object', properties: { date: { type: 'string' } }, required: ['date'], additionalProperties: false }, strict: true } }; }

test('所有接口验证Bearer，健康与模型列表只返回公开模型信息', async t => {
  let calls = 0;
  const f = await gateway(t, async action => { calls++; assert.equal(action, 'chatgpt_status'); return { ok: true, models: { fastName: 'fast-upstream', thinkingName: 'thinking-upstream' }, accessToken: 'private-upstream-token' }; });
  for (const route of ['/health', '/v1/models', '/v1/chat/completions']) { const response = await f.request(route, route.includes('completions') ? { model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }] } : undefined, 'wrong-token'); assert.equal(response.status, 401); }
  assert.equal(calls, 0);
  const health = await f.request('/health'); assert.equal(health.status, 200); assert(!JSON.stringify(await health.json()).includes('private-upstream-token'));
  const models = await (await f.request('/v1/models')).json(); assert.deepEqual(models.data.map(value => value.id), ['navi-auto', 'navi-fast', 'navi-thinking']); assert.equal(models.data[1].name, 'fast-upstream'); assert.equal(calls, 2);
});

test('普通Chat转Responses，system成为developer，思考选择真实传递', async t => {
  let received;
  const f = await gateway(t, async (action, input) => { received = { action, input }; return textOutput(); });
  const response = await f.request('/v1/chat/completions', { model: 'navi-thinking', messages: [{ role: 'system', content: '系统要求' }, { role: 'user', content: [{ type: 'text', text: '消息' }] }] });
  assert.equal(response.status, 200); const result = await response.json();
  assert.equal(received.action, 'chatgpt_complete'); assert.equal(received.input.mode, 'thinking'); assert.equal(received.input.messages[0].role, 'developer'); assert.equal(received.input.messages[1].content[0].type, 'input_text');
  assert.equal(result.model, 'navi-thinking'); assert.equal(result.choices[0].message.content, '你好'); assert.equal(result.choices[0].finish_reason, 'stop'); assert.deepEqual(result.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
});

test('函数工具调用与工具结果往返完整，不把工具当成普通文字', async t => {
  const received = [];
  const f = await gateway(t, async (action, input) => {
    received.push(input);
    return received.length === 1 ? { ok: true, responseId: 'tool-response', text: '', output: [{ type: 'reasoning', summary: [] }, { type: 'function_call', namespace: 'functions', call_id: 'call-real-1', name: 'read_calendar', arguments: '{"date":"2026-10-29"}' }] } : textOutput('下午有两个约定');
  });
  const base = { model: 'navi-fast', tools: [toolDefinition()], tool_choice: { type: 'function', function: { name: 'read_calendar' } }, parallel_tool_calls: false };
  const first = await (await f.request('/v1/chat/completions', { ...base, messages: [{ role: 'user', content: '查日历' }] })).json();
  const assistant = first.choices[0].message;
  assert.equal(first.choices[0].finish_reason, 'tool_calls'); assert.equal(assistant.content, null); assert.equal(assistant.tool_calls[0].id, 'call-real-1'); assert.equal(assistant.tool_calls[0].function.arguments, '{"date":"2026-10-29"}');
  assert.deepEqual(received[0].tools[0], { type: 'function', name: 'read_calendar', description: '读取日历', parameters: toolDefinition().function.parameters, strict: true });
  assert.deepEqual(received[0].toolChoice, { type: 'function', name: 'read_calendar' }); assert.equal(received[0].parallelToolCalls, false);
  const second = await f.request('/v1/chat/completions', { ...base, tool_choice: 'auto', messages: [{ role: 'user', content: '查日历' }, assistant, { role: 'tool', tool_call_id: 'call-real-1', content: '{"events":["14:00拜访甲","16:00拜访乙"]}' }] });
  assert.equal(second.status, 200); assert.equal((await second.json()).choices[0].message.content, '下午有两个约定');
  const call = received[1].messages.find(message => message.type === 'function_call'), result = received[1].messages.find(message => message.type === 'function_call_output');
  assert.equal(call.call_id, 'call-real-1'); assert.equal(call.name, 'read_calendar'); assert.equal(result.call_id, call.call_id); assert.equal(result.output, '{"events":["14:00拜访甲","16:00拜访乙"]}'); assert.equal(received.length, 2);
});

test('SSE保留并行工具、用量、finish_reason和唯一DONE终止', async t => {
  let calls = 0;
  const f = await gateway(t, async () => { calls++; return { ...textOutput('先查询两个来源'), output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '先查询两个来源' }] }, { type: 'function_call', call_id: 'a', name: 'read_calendar', arguments: '{"date":"2026-10-29"}' }, { type: 'function_call', call_id: 'b', name: 'read_calendar', arguments: '{"date":"2026-10-30"}' }] }; });
  const response = await f.request('/v1/chat/completions', { model: 'navi-fast', messages: [{ role: 'user', content: '查询' }], tools: [toolDefinition()], stream: true, stream_options: { include_usage: true } });
  assert.equal(response.status, 200); assert(response.headers.get('content-type').includes('text/event-stream'));
  const raw = await response.text(), lines = raw.trim().split('\n\n').map(line => line.slice(6));
  assert.equal(lines.at(-1), '[DONE]'); assert.equal(lines.filter(line => line === '[DONE]').length, 1);
  const events = lines.slice(0, -1).map(JSON.parse); assert.equal(events[0].choices[0].delta.role, 'assistant');
  const tools = events.flatMap(event => event.choices.flatMap(choice => choice.delta.tool_calls || [])); assert.deepEqual(tools.map(value => [value.index, value.id]), [[0, 'a'], [1, 'b']]); assert.equal(tools[1].function.arguments, '{"date":"2026-10-30"}');
  assert(events.some(event => event.choices[0]?.finish_reason === 'tool_calls')); assert.equal(events.at(-1).usage.total_tokens, 10); assert.equal(events.at(-1).choices.length, 0); assert.equal(calls, 1);
});

test('纯文字SSE正常停止，不把思考内容或加密字段暴露给调用者', async t => {
  const f = await gateway(t, async () => ({ ...textOutput('完成'), output: [{ type: 'reasoning', encrypted_content: 'private-reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }] }));
  const raw = await (await f.request('/v1/chat/completions', { model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }], stream: true })).text();
  assert(raw.includes('"finish_reason":"stop"')); assert(raw.endsWith('data: [DONE]\n\n')); assert(!raw.includes('private-reasoning'));
});

test('上游异常只调用一次，HTTP错误不泄露令牌、原消息或诊断', async t => {
  let calls = 0;
  const f = await gateway(t, async () => { calls++; throw new Error('Bearer private-token, 用户原文与 schema error'); });
  const response = await f.request('/v1/chat/completions', { model: 'navi-fast', messages: [{ role: 'user', content: '用户原文' }], stream: true });
  assert.equal(response.status, 502); const raw = await response.text(); assert(!raw.includes('private-token')); assert(!raw.includes('用户原文')); assert(!raw.includes('schema')); assert.equal(calls, 1);
});

test('拒绝无法真实传递的生成参数和未知模型，不调用上游', async t => {
  let calls = 0; const f = await gateway(t, async () => { calls++; return textOutput(); });
  const base = { model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }] };
  for (const extra of [{ temperature: 0 }, { max_tokens: 100 }, { max_completion_tokens: 100 }, { top_p: 1 }, { response_format: { type: 'json_object' } }, { stop: ['x'] }, { reasoning_effort: 'low' }, { model: 'unknown' }, { n: 2 }, { stream_options: { include_usage: true } }, { stream: 'true' }]) {
    assert.equal((await f.request('/v1/chat/completions', { ...base, ...extra })).status, 400);
  }
  assert.equal(calls, 0);
});

test('网关只转发明确启用的 JSON 回复和本档位推理级别', async t => {
  const calls = [];
  const f = await gateway(t, async (_, input) => { calls.push(input); return textOutput('{"reply":"收到"}'); }, '127.0.0.1', {
    replyJsonObject: true, reasoningEffort: { fast: 'low', thinking: 'high' },
  });
  const base = { model: 'navi-fast', messages: [{ role: 'user', content: '以 JSON 回复' }] };
  const accepted = await f.request('/v1/chat/completions', { ...base, response_format: { type: 'json_object' }, reasoning_effort: 'low' });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).choices[0].message.content, '{"reply":"收到"}');
  assert.equal(calls[0].responseFormat, 'json_object');
  assert.equal(calls[0].reasoningEffort, 'low');
  assert.equal((await f.request('/v1/chat/completions', { ...base, model: 'navi-thinking', reasoning_effort: 'high' })).status, 200);
  assert.equal(calls[1].reasoningEffort, 'high');
  for (const settings of [
    { response_format: null },
    { response_format: { type: 'json_schema' } },
    { response_format: { type: 'json_object', schema: {} } },
    { response_format: { type: 'json_object' }, tools: [toolDefinition()] },
    { reasoning_effort: null },
    { reasoning_effort: 'high' },
    { model: 'navi-auto', reasoning_effort: 'low' },
  ]) {
    const rejected = await f.request('/v1/chat/completions', { ...base, ...settings });
    assert.equal(rejected.status, 400);
  }
  assert.equal(calls.length, 2);
});

test('畸形工具和未实现的消息格式明确拒绝，工具参数不会被静默省略', async t => {
  let calls = 0; const f = await gateway(t, async () => { calls++; return textOutput(); });
  const base = { model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }] };
  for (const extra of [
    { tools: [{ type: 'web_search_preview' }] },
    { tools: [{ type: 'function', function: { name: 'read', parameters: 'not-schema' } }] },
    { tools: [toolDefinition()], tool_choice: { type: 'function', function: { name: 'unknown' } } },
    { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_calendar', arguments: { date: 'x' } } }] }] },
    { messages: [{ role: 'tool', content: '结果' }] },
    { messages: [{ role: 'function', content: '旧格式' }] },
    { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'x', format: 'wav' } }] }] },
    { messages: [{ role: 'user', content: 'hi', unsupported: 'private-body' }] },
  ]) { const response = await f.request('/v1/chat/completions', { ...base, ...extra }); assert.equal(response.status, 400); assert(!(await response.text()).includes('private-body')); }
  assert.equal(calls, 0);
});

test('网关按请求隔离缓存键，拒绝原始租户标识和格式错误', async t => {
  const calls = [];
  const f = await gateway(t, async (_, input) => { calls.push(input); return textOutput('收到'); });
  const base = { model: 'navi-fast', messages: [{ role: 'user', content: '相同提示词' }] };
  const first = 'a'.repeat(64), second = 'b'.repeat(64);
  for (const prompt_cache_key of [first, first, second, undefined]) {
    const response = await f.request('/v1/chat/completions', { ...base, prompt_cache_key });
    assert.equal(response.status, 200);
    assert.ok(!(await response.text()).includes(prompt_cache_key ?? 'promptCacheKey'));
  }
  for (const prompt_cache_key of ['tenant-private-id', null, 'a'.repeat(65), { value: first }]) {
    const response = await f.request('/v1/chat/completions', { ...base, prompt_cache_key });
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /tenant-private-id/);
  }
  assert.deepEqual(calls.map(input => input.promptCacheKey), [first, first, second, undefined]);
});

test('回环地址、Bearer长度和listen覆盖都不能意外开放公网', async t => {
  for (const host of ['0.0.0.0', 'localhost', '::', '192.168.1.1']) assert.throws(() => createModelGateway({ host, port: 0, token: TOKEN, invoke: async () => ({}) }), /回环/);
  assert.throws(() => createModelGateway({ token: 'short', invoke: async () => ({}) }), /24/);
  assert.throws(() => createModelGateway({ token: 'x'.repeat(24) + '\n', invoke: async () => ({}) }), /24/);
  const f = await gateway(t, async () => textOutput()); assert.equal(f.server.address().address, '127.0.0.1');
  assert.throws(() => f.server.listen(0, '0.0.0.0'), /回环/); assert.throws(() => f.server.listen('/tmp/unix-gateway'), /回环/);
});

test('IPv6入口只绑定明确的::1回环', async t => {
  const f = await gateway(t, async () => ({ ok: true, models: {} }), '::1'); assert.equal(f.server.address().address, '::1'); assert.equal((await f.request('/health')).status, 200);
});

test('固定路由与JSON编码校验不回显原始请求', async t => {
  let calls = 0; const f = await gateway(t, async () => { calls++; return textOutput(); });
  assert.equal((await f.request('/v1/chat/completions?bypass=1', {})).status, 404);
  assert.equal((await f.request('/v1/chat/completions')).status, 405);
  const bad = await fetch(f.url + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{"private-message' }); assert.equal(bad.status, 400); assert(!(await bad.text()).includes('private-message'));
  const media = await fetch(f.url + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/plain' }, body: '{}' }); assert.equal(media.status, 415); assert.equal(calls, 0);
});

test('无效上游工具结果不能当成普通成功回复，也不会重试', async t => {
  let calls = 0; const f = await gateway(t, async () => { calls++; return { ok: true, text: '看似成功', output: [{ type: 'function_call', name: 'read_calendar', arguments: '{}' }] }; });
  const response = await f.request('/v1/chat/completions', { model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }], tools: [toolDefinition()] }); assert.equal(response.status, 502); assert.equal(calls, 1); assert(!(await response.text()).includes('看似成功'));
});

test('图片片段保留为Responses输入，未实现的文件类型拒绝', () => {
  const result = toResponses({ model: 'navi-fast', messages: [{ role: 'user', content: [{ type: 'text', text: '图片说明' }, { type: 'image_url', image_url: { url: 'https://example.com/image.png', detail: 'high' } }] }, { role: 'tool', tool_call_id: 'image-tool', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } }] }] });
  assert.equal(result.input.messages[0].content[1].type, 'input_image'); assert.equal(result.input.messages[1].output[0].image_url, 'data:image/png;base64,YWJj');
  assert.throws(() => toResponses({ model: 'navi-fast', messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'x' } }] }] }), /暂不支持/);
});

test('拒绝和缺失用量保持真实状态，不伪造计数', () => {
  const result = toCompletion({ ok: true, output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: '无法处理此请求' }] }] }, 'navi-fast');
  assert.equal(result.choices[0].message.refusal, '无法处理此请求'); assert.equal(result.usage, undefined);
});

// 用内存流模拟子进程，只验证固定命令和STDIO信封，不执行任何服务器程序。
function childStub(onInput, exitCode = 0) {
  const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
  const chunks = []; child.stdin.on('data', chunk => chunks.push(chunk));
  child.stdin.on('finish', () => queueMicrotask(() => { const output = onInput(Buffer.concat(chunks).toString('utf8')); child.stdout.write(typeof output === 'string' ? output : JSON.stringify(output)); child.emit('close', exitCode); }));
  return child;
}

test('STDIO复用固定flock入口与独立配置，请求不进入shell或命令参数', async () => {
  const captures = []; const config = { workspaceConfig: '/etc/navi-v2/config.json', entryPath: '/opt/navi-v2/server/workspace-server.mjs', lockFile: '/var/lib/navi-v2/service.lock' };
  const invoke = createStdioInvoker(config, { spawnImpl: (command, args, options) => { captures.push({ command, args, options }); return childStub(raw => { const envelope = JSON.parse(raw); assert.equal(envelope.action, 'workspace_v2'); assert.equal(envelope.request.action, 'chatgpt_complete'); assert.equal(envelope.request.input.messages[0].content, '$(不会执行)'); return textOutput(); }); } });
  const result = await invoke('chatgpt_complete', { messages: [{ role: 'user', content: '$(不会执行)' }], mode: 'fast' });
  assert.equal(result.text, '你好'); assert.equal(captures.length, 1); assert.equal(captures[0].command, '/usr/bin/flock'); assert.deepEqual(captures[0].args, ['-w', '55', config.lockFile, '/usr/bin/node', config.entryPath, '--stdio']); assert.equal(captures[0].options.env.NAVI_V2_CONFIG, config.workspaceConfig); assert.equal(captures[0].options.shell, undefined); assert(!JSON.stringify(captures[0].args).includes('不会执行'));
});

test('STDIO失败不重发且不返回stderr或上游原文', async () => {
  let calls = 0;
  const config = { workspaceConfig: '/etc/config', entryPath: '/opt/entry.mjs', lockFile: '/var/lock/navi.lock' };
  const invoke = createStdioInvoker(config, { spawnImpl: () => { calls++; const child = childStub(() => 'private-upstream-token', 1); queueMicrotask(() => child.stderr.write('Bearer private-error')); return child; } });
  await assert.rejects(invoke('chatgpt_status'), error => !error.message.includes('private')); assert.equal(calls, 1);
  assert.throws(() => createStdioInvoker({ ...config, entryPath: 'relative.mjs' }), /绝对/);
  await assert.rejects(invoke('arbitrary-command'), /不支持/); assert.equal(calls, 1);
});

test('无参数函数和拒绝历史都能按Chat语义正常转换', () => {
  const converted = toResponses({ model: 'navi-fast', tools: [{ type: 'function', function: { name: 'list_calendars' } }], messages: [{ role: 'assistant', content: null, refusal: '暂时无法完成这个要求' }, { role: 'user', content: '那请列出我的日历' }] });
  assert.deepEqual(converted.input.tools[0].parameters, { type: 'object', properties: {} });
  assert.equal(converted.input.messages[0].role, 'assistant'); assert.equal(converted.input.messages[0].content, '暂时无法完成这个要求');
});

test('SDK重试标记阻止自动重放，零标记正常请求且非法标记拒绝', async t => {
  let calls = 0; const f = await gateway(t, async () => { calls++; return textOutput(); });
  const request = retry => fetch(f.url + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'x-stainless-retry-count': retry }, body: JSON.stringify({ model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }] }) });
  for (const retry of ['1', '2', '100']) { const response = await request(retry); assert.equal(response.status, 409); assert.equal((await response.json()).error.code, 'automatic_retry_blocked'); }
  assert.equal(calls, 0); assert.equal((await request('0')).status, 200); assert.equal(calls, 1); assert.equal((await request('invalid')).status, 400); assert.equal(calls, 1);
});

test('上游授权与配额状态准确映射，安全说明保留且原始诊断隐藏', async t => {
  const failures = [
    { ok: false, statusCode: 401, errorCode: 'expired', reply: '请在服务器重新登录ChatGPT' },
    { ok: false, statusCode: 403, reply: '这个账户暂时没有模型权限' },
    { ok: false, statusCode: 429, reply: '套餐用量暂时不足，请稍后重试' },
    { ok: false, statusCode: 429, reply: 'Bearer private-token schema failed' },
    { ok: false, statusCode: 500, reply: 'private-provider-diagnostic' },
  ];
  let calls = 0; const f = await gateway(t, async () => failures[calls++]);
  const payload = { model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }] };
  const first = await f.request('/v1/chat/completions', payload); assert.equal(first.status, 401); assert.equal((await first.json()).error.message, failures[0].reply);
  const second = await f.request('/v1/chat/completions', payload); assert.equal(second.status, 403); assert.equal((await second.json()).error.type, 'permission_error');
  const third = await f.request('/v1/chat/completions', payload); assert.equal(third.status, 429); assert.equal((await third.json()).error.message, failures[2].reply);
  const fourth = await f.request('/v1/chat/completions', payload); assert.equal(fourth.status, 429); assert(!(await fourth.text()).includes('private-token'));
  const fifth = await f.request('/v1/chat/completions', payload); assert.equal(fifth.status, 502); assert(!(await fifth.text()).includes('private-provider-diagnostic')); assert.equal(calls, 5);
});

test('工具结果附带名称仍使用原call_id，无参工具自动补空参数表', () => {
  const converted = toResponses({ model: 'navi-fast', tools: [{ type: 'function', function: { name: 'list_calendars' } }], messages: [{ role: 'tool', name: 'list_calendars', tool_call_id: 'unchanged-call', content: '[]' }] });
  assert.deepEqual(converted.input.tools[0].parameters, { type: 'object', properties: {} });
  assert.deepEqual(converted.input.messages[0], { type: 'function_call_output', call_id: 'unchanged-call', output: '[]' });
});

test('auto别名传递独立模式并保留兼容响应与实际模型头', async t => {
  const received = [];
  const f = await gateway(t, async (action, input) => { received.push(input); return { ...textOutput('自动选择结果'), model: 'gpt-5.4-mini' }; });
  for (const stream of [false, true]) {
    const response = await f.request('/v1/chat/completions', { model: 'navi-auto', messages: [{ role: 'user', content: 'hi' }], stream });
    assert.equal(response.status, 200); assert.equal(response.headers.get('x-navi-actual-model'), 'gpt-5.4-mini');
    if (stream) { const data = await response.text(); assert(data.includes('"model":"navi-auto"')); assert(data.endsWith('data: [DONE]\n\n')); }
    else assert.equal((await response.json()).model, 'navi-auto');
  }
  assert.deepEqual(received.map(value => value.mode), ['auto', 'auto']);
  assert.equal(toResponses({ model: 'navi-fast', messages: [{ role: 'user', content: 'hi' }] }).input.mode, 'fast');
  assert.equal(toResponses({ model: 'navi-thinking', messages: [{ role: 'user', content: 'hi' }] }).input.mode, 'thinking');
});

test('auto别名出现在模型列表和健康响应，保留已有别名', async t => {
  const f = await gateway(t, async () => ({ ok: true, models: { autoName: 'automatic', fastName: 'fast-model', thinkingName: 'thinking-model' } }));
  const list = await (await f.request('/v1/models')).json(); assert.deepEqual(list.data.map(value => value.id), ['navi-auto', 'navi-fast', 'navi-thinking']); assert.equal(list.data[0].name, 'automatic');
  const health = await (await f.request('/health')).json(); assert.deepEqual(health.models, ['navi-auto', 'navi-fast', 'navi-thinking']);
});

test('auto实际模型头过滤控制字符、URL、对象和过长内容', async t => {
  const unsafe = ['gpt-model\r\nx-injected:secret', 'https://example.com/private', 'Bearer private-token', { model: 'not-a-string' }, 'x'.repeat(129)];
  let index = 0; const f = await gateway(t, async () => ({ ...textOutput(), model: unsafe[index++] }));
  for (const value of unsafe) {
    const response = await f.request('/v1/chat/completions', { model: 'navi-auto', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.status, 200); assert.equal(response.headers.get('x-navi-actual-model'), null); assert.equal((await response.json()).model, 'navi-auto');
  }
});

// 网关拒绝上游擅自增加的工具权限，错误响应不返回执行参数。
for (const options of [
  { tools:[toolDefinition()], tool_choice:'none' },
  { tools:[toolDefinition()], tool_choice:'auto' },
  {},
]) {
  test(`拒绝未授权exec工具输出：${options.tool_choice || '无工具'}`, async t => {
    const f=await gateway(t,async()=>({ok:true,output:[{type:'function_call',call_id:'bad',name:'exec',arguments:'{"command":"do-not-run"}'}]}));
    const response=await f.request('/v1/chat/completions',{model:'navi-fast',messages:[{role:'user',content:'日程问题'}],...options});
    assert.equal(response.status,502); const body=await response.text();assert(!body.includes('do-not-run'));
  });
}
