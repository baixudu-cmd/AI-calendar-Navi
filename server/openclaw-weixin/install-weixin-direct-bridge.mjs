// 给已验证版本的微信插件安装可回退的直连分支，保留配对鉴权和媒体处理。
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const oldMarkers = ["// NAVI_DIRECT_BRIDGE_V1", "// NAVI_DIRECT_BRIDGE_V2"];
const marker = "// NAVI_DIRECT_BRIDGE_V3";
const monitorMarker = "// NAVI_DIRECT_RECEIPT_RECOVERY_V1";

// 仅在鉴权、路由和上下文保存之后插入；上游结构变化时拒绝修改。
export function patchWeixinProcessMessage(source) {
  if (source.includes(marker)) return source;
  const anchor = /^[ \t]*const humanDelay = deps\.channelRuntime\.reply\.resolveHumanDelayConfig\(deps\.config, route\.agentId\);/gm;
  const matches = [...source.matchAll(anchor)];
  if (matches.length !== 1) throw new Error("微信插件入口结构变化，未安装直连。");
  const prefix = source.slice(0, matches[0].index);
  for (const required of ["directDmOutcome === \"unauthorized\"", "resolveAgentRoute", "recordInboundSession", "setContextToken(deps.accountId"]) {
    if (!prefix.includes(required)) throw new Error("微信插件缺少预期鉴权和上下文处理，未安装直连。");
  }
  // 升级仓库此前安装的完整分支，保留补丁之外的上游源码。
  const oldMarker = oldMarkers.find(value => prefix.includes(value));
  if (oldMarker) {
    const oldStart = prefix.lastIndexOf("\n", prefix.indexOf(oldMarker));
    const oldBlock = prefix.slice(oldStart).trim();
    if (prefix.split(oldMarker).length !== 2 || !oldBlock.startsWith(oldMarker) ||
      !oldBlock.includes("bridge.handleDirectWeixinMessage") || !oldBlock.includes("emitWeixinMessageSent") ||
      !oldBlock.endsWith("return;\n  }")) throw new Error("已安装的微信直连结构变化，未升级。");
    return patchWeixinProcessMessage(source.slice(0, oldStart) + source.slice(matches[0].index));
  }
  const typed = source.includes("export type ProcessMessageDeps");
  const parameters = typed ? "text: string, address?: { contextToken: string }" : "text, address";
  const block = `
  ${marker}
  if (process.env.NAVI_DIRECT_BRIDGE_MODULE && route.agentId === process.env.NAVI_DIRECT_AGENT_ID) {
    const bridge = await import(process.env.NAVI_DIRECT_BRIDGE_MODULE);
    await (bridge.acceptDirectWeixinMessage ?? bridge.handleDirectWeixinMessage)({
      accountId: deps.accountId,
      senderId,
      messageId: full.message_id,
      text: rawBody,
      mediaPath: ctx.MediaPath,
      mediaType: ctx.MediaType,
      deliveryContextToken: bridge.recoverDirectWeixinReplies ? (contextToken ?? "") : undefined,
      send: async (${parameters}) => sendNaviReceipt({
        to: ctx.To, text, accountId: deps.accountId, baseUrl: deps.baseUrl, token: deps.token,
        contextToken: address?.contextToken ?? contextToken,
      }),
    });
    return;
  }
`;
  const addressType = typed ? ": { to: string; text: string; accountId: string; baseUrl: string; token?: string; contextToken?: string }" : "";
  const send = `

// 对首发和重启补发执行相同的微信出站钩子。调用发送接口后不再把异常视为未发送。
export async function sendNaviReceipt({ to, text, accountId, baseUrl, token, contextToken }${addressType}) {
  let outgoing;
  try {
    outgoing = await applyWeixinMessageSendingHook({ to, text, accountId });
  } catch {
    throw Object.assign(new Error("微信发送钩子暂不可用"), { code: "WECHAT_REPLY_CONFIRMED_UNSENT" });
  }
  if (outgoing.cancelled) return;
  try {
    await sendMessageWeixin({ to, text: outgoing.text, opts: { baseUrl, token, contextToken } });
    emitWeixinMessageSent({ to, content: outgoing.text, success: true, accountId });
  } catch {
    emitWeixinMessageSent({ to, content: outgoing.text, success: false, error: "Navi reply delivery failed", accountId });
    throw new Error("Navi reply delivery failed");
  }
}
`;
  return source.slice(0, matches[0].index) + block + source.slice(matches[0].index) + send;
}

// 从已启动的原账号补发回执，不必等待一条新的微信消息。
export function patchWeixinMonitor(source) {
  if (source.includes(monitorMarker)) return source;
  const importLine = 'import { processOneMessage } from "../messaging/process-message.js";';
  const anchor = /^[ \t]*const configManager = new WeixinConfigManager\(\{ baseUrl, token \}, log\);/gm;
  const matches = [...source.matchAll(anchor)];
  if (matches.length !== 1 || source.split(importLine).length !== 2) throw new Error("微信监听结构变化，未安装回执恢复。");
  const block = `  ${monitorMarker}
  if (process.env.NAVI_DIRECT_BRIDGE_MODULE && process.env.NAVI_DIRECT_AGENT_ID) {
    void (async () => {
      const bridge = await import(process.env.NAVI_DIRECT_BRIDGE_MODULE);
      await bridge.recoverDirectWeixinReplies?.({
        accountId,
        send: (text${source.includes("export type MonitorWeixinOpts") ? ": string" : ""}, address${source.includes("export type MonitorWeixinOpts") ? ": { senderId: string; contextToken: string }" : ""}) => {
          if (!abortSignal?.aborted) return sendNaviReceipt({ to: address.senderId, text, accountId, baseUrl, token, contextToken: address.contextToken });
          throw Object.assign(new Error("微信监听已停止"), { code: "WECHAT_REPLY_CONFIRMED_UNSENT" });
        },
      });
    })().catch(() => errLog("Navi 微信回执恢复未完成"));
  }
`;
  return (source.slice(0, matches[0].index) + block + source.slice(matches[0].index))
    .replace(importLine, 'import { processOneMessage, sendNaviReceipt } from "../messaging/process-message.js";');
}

// 显式传入插件与备份目录，避免猜测安装位置或覆盖旧备份。
function main() {
  const [pluginDir, backupDir, mode] = process.argv.slice(2);
  if (!pluginDir || !backupDir) throw new Error("用法：node openclaw-weixin/install-weixin-direct-bridge.mjs <插件目录> <新备份目录> [--check]");
  const plugin = resolve(pluginDir);
  const metadata = JSON.parse(readFileSync(join(plugin, "package.json"), "utf8"));
  if (metadata.name !== "@tencent-weixin/openclaw-weixin" || metadata.version !== "2.4.3") throw new Error("仅验证过微信插件 2.4.3，未修改其他版本。");
  const files = [
    ["src/messaging/process-message.ts", patchWeixinProcessMessage, "process-message.ts"],
    ["dist/src/messaging/process-message.js", patchWeixinProcessMessage, "process-message.js"],
    ["src/monitor/monitor.ts", patchWeixinMonitor, "monitor.ts"],
    ["dist/src/monitor/monitor.js", patchWeixinMonitor, "monitor.js"],
  ];
  const changes = files.map(([relative, patch, basename]) => {
    const file = join(plugin, relative);
    return { file, basename, content: patch(readFileSync(file, "utf8")) };
  });
  if (mode === "--check") { console.log("WEIXIN_DIRECT_PATCH_COMPATIBLE"); return; }
  mkdirSync(backupDir, { mode: 0o700 });
  for (const change of changes) copyFileSync(change.file, join(backupDir, change.basename));
  for (const change of changes) writeFileSync(change.file, change.content, "utf8");
  console.log("WEIXIN_DIRECT_PATCH_INSTALLED");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
