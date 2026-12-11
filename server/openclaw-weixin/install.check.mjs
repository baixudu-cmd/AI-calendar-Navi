// 在内存中验证官方插件适配器，测试不接触已安装的插件或真实微信。
import test from 'node:test';
import assert from 'node:assert/strict';
import { patchWeixinMonitor, patchWeixinProcessMessage } from './install-weixin-direct-bridge.mjs';

const source = [
  'if (directDmOutcome === "unauthorized") return;',
  'const route = resolveAgentRoute();',
  'await recordInboundSession();',
  'setContextToken(deps.accountId, contextToken);',
  'const humanDelay = deps.channelRuntime.reply.resolveHumanDelayConfig(deps.config, route.agentId);'
].join('\n');

test('微信直连保留原始鉴权、路由和会话记录，重复安装不插入第二段', () => {
  const patched = patchWeixinProcessMessage(source);
  const marker = patched.indexOf('NAVI_DIRECT_BRIDGE_MODULE');
  assert.ok(marker > patched.indexOf('setContextToken'));
  assert.ok(marker < patched.indexOf('const humanDelay'));
  assert.equal(patchWeixinProcessMessage(patched), patched);
  assert.match(patched, /route\.agentId === process\.env\.NAVI_DIRECT_AGENT_ID/);
  assert.match(patchWeixinProcessMessage('export type ProcessMessageDeps = {};\n' + source), /send: async \(text: string, address\?: \{ contextToken: string \}\)/);
});

test('插件缺少鉴权步骤或存在多个候选入口时拒绝修改', () => {
  assert.throws(() => patchWeixinProcessMessage(source.replace('unauthorized', 'changed')), /鉴权/);
  assert.throws(() => patchWeixinProcessMessage(source + '\n' + source), /结构变化/);
});

test('两个旧版本原地升级并保留鉴权，兼容原桥接入口', () => {
  const latest = patchWeixinProcessMessage(source);
  for (const [version, handler] of [[1, 'bridge.handleDirectWeixinMessage'], [2, '(bridge.acceptDirectWeixinMessage ?? bridge.handleDirectWeixinMessage)']]) {
    const block = [
      '',
      '  // NAVI_DIRECT_BRIDGE_V' + version,
      '  if (process.env.NAVI_DIRECT_BRIDGE_MODULE && route.agentId === process.env.NAVI_DIRECT_AGENT_ID) {',
      '    const bridge = await import(process.env.NAVI_DIRECT_BRIDGE_MODULE);',
      '    await ' + handler + '({ send: async text => emitWeixinMessageSent({ content: text }) });',
      '    return;',
      '  }',
      '',
    ].join('\n');
    const previous = source.replace('const humanDelay', block + 'const humanDelay');
    assert.equal(patchWeixinProcessMessage(previous), latest);
    assert.throws(() => patchWeixinProcessMessage(previous.replace(handler, 'other')), /结构变化/);
  }
});

test('微信账号启动时即恢复回执，不依赖收到新消息', async () => {
  const monitor = [
    'import { processOneMessage } from "../messaging/process-message.js";',
    'export async function start(moduleUrl, sendNaviReceipt, onError) {',
    '  const process = { env: { NAVI_DIRECT_BRIDGE_MODULE: moduleUrl, NAVI_DIRECT_AGENT_ID: "navi" } };',
    '  const accountId = "isolated", baseUrl = "https://example.invalid", token = "fake-host-token", abortSignal = undefined;',
    '  const errLog = onError, log = () => {};',
    '  const WeixinConfigManager = class {};',
    '  const configManager = new WeixinConfigManager({ baseUrl, token }, log);',
    '}',
  ].join('\n');
  const patched = patchWeixinMonitor(monitor);
  assert.equal(patchWeixinMonitor(patched), patched);
  assert.throws(() => patchWeixinMonitor(monitor.replace('new WeixinConfigManager', 'new Other')), /结构变化/);
  const moduleUrl = body => 'data:text/javascript;base64,' + Buffer.from(body).toString('base64');
  const starter = await import(moduleUrl(patched.replace(/^import .*;\n/, '')));
  const provider = moduleUrl('export async function recoverDirectWeixinReplies({ accountId, send }) { await send(accountId, { senderId: "one-user", contextToken: "original-context" }); }');
  const observed = Promise.withResolvers();
  await starter.start(provider, observed.resolve, observed.reject);
  assert.deepEqual(await observed.promise, {
    to: 'one-user', accountId: 'isolated', baseUrl: 'https://example.invalid', token: 'fake-host-token',
    contextToken: 'original-context', text: 'isolated',
  });
});
