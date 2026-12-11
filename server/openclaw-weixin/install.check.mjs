// 在内存中验证官方插件适配器，测试不接触已安装的插件或真实微信。
import test from 'node:test';
import assert from 'node:assert/strict';
import { patchWeixinProcessMessage } from './install-weixin-direct-bridge.mjs';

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
  assert.match(patchWeixinProcessMessage('export type ProcessMessageDeps = {};\n' + source), /send: async \(text: string\)/);
});

test('插件缺少鉴权步骤或存在多个候选入口时拒绝修改', () => {
  assert.throws(() => patchWeixinProcessMessage(source.replace('unauthorized', 'changed')), /鉴权/);
  assert.throws(() => patchWeixinProcessMessage(source + '\n' + source), /结构变化/);
});

test('已安装的 V1 原地升级到持久入队接口，旧桥接入口仍可使用', () => {
  const latest = patchWeixinProcessMessage(source);
  const previous = latest.replace('NAVI_DIRECT_BRIDGE_V2', 'NAVI_DIRECT_BRIDGE_V1')
    .replace('(bridge.acceptDirectWeixinMessage ?? bridge.handleDirectWeixinMessage)', 'bridge.handleDirectWeixinMessage');
  assert.equal(patchWeixinProcessMessage(previous), latest);
  assert.throws(() => patchWeixinProcessMessage(previous.replace('await bridge.handleDirectWeixinMessage', 'await other')), /结构变化/);
});
