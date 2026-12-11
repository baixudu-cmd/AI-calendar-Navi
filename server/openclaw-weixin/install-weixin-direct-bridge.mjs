// 给已验证版本的微信插件安装可回退的直连分支，保留配对鉴权和媒体处理。
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const oldMarker = "// NAVI_DIRECT_BRIDGE_V1";
const marker = "// NAVI_DIRECT_BRIDGE_V2";

// 仅在鉴权、路由和上下文保存之后插入；上游结构变化时拒绝修改。
export function patchWeixinProcessMessage(source) {
  if (source.includes(marker)) return source;
  // 已安装 V1 时只升级原来的直连调用，不重复插入分支。
  if (source.includes(oldMarker)) {
    const current = "const bridge = await import(process.env.NAVI_DIRECT_BRIDGE_MODULE);\n    await bridge.handleDirectWeixinMessage({";
    if (source.split(oldMarker).length !== 2 || source.split(current).length !== 2) throw new Error("已安装的微信直连结构变化，未升级。");
    return source.replace(oldMarker, marker).replace(current,
      "const bridge = await import(process.env.NAVI_DIRECT_BRIDGE_MODULE);\n    await (bridge.acceptDirectWeixinMessage ?? bridge.handleDirectWeixinMessage)({");
  }
  const anchor = /^[ \t]*const humanDelay = deps\.channelRuntime\.reply\.resolveHumanDelayConfig\(deps\.config, route\.agentId\);/gm;
  const matches = [...source.matchAll(anchor)];
  if (matches.length !== 1) throw new Error("微信插件入口结构变化，未安装直连。");
  const prefix = source.slice(0, matches[0].index);
  for (const required of ["directDmOutcome === \"unauthorized\"", "resolveAgentRoute", "recordInboundSession", "setContextToken(deps.accountId"]) {
    if (!prefix.includes(required)) throw new Error("微信插件缺少预期鉴权和上下文处理，未安装直连。");
  }
  const parameter = source.includes("export type ProcessMessageDeps") ? "text: string" : "text";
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
      send: async (${parameter}) => {
        const outgoing = await applyWeixinMessageSendingHook({ to: ctx.To, text, accountId: deps.accountId });
        if (outgoing.cancelled) return;
        try {
          await sendMessageWeixin({ to: ctx.To, text: outgoing.text, opts: { baseUrl: deps.baseUrl, token: deps.token, contextToken } });
          emitWeixinMessageSent({ to: ctx.To, content: outgoing.text, success: true, accountId: deps.accountId });
        } catch {
          emitWeixinMessageSent({ to: ctx.To, content: outgoing.text, success: false, error: "Navi reply delivery failed", accountId: deps.accountId });
          throw new Error("Navi reply delivery failed");
        }
      },
    });
    return;
  }
`;
  return source.slice(0, matches[0].index) + block + source.slice(matches[0].index);
}

// 显式传入插件与备份目录，避免猜测安装位置或覆盖旧备份。
function main() {
  const [pluginDir, backupDir, mode] = process.argv.slice(2);
  if (!pluginDir || !backupDir) throw new Error("用法：node openclaw-weixin/install-weixin-direct-bridge.mjs <插件目录> <新备份目录> [--check]");
  const plugin = resolve(pluginDir);
  const metadata = JSON.parse(readFileSync(join(plugin, "package.json"), "utf8"));
  if (metadata.name !== "@tencent-weixin/openclaw-weixin" || metadata.version !== "2.4.3") throw new Error("仅验证过微信插件 2.4.3，未修改其他版本。");
  const changes = ["src/messaging/process-message.ts", "dist/src/messaging/process-message.js"].map(relative => {
    const file = join(plugin, relative);
    return { file, relative, content: patchWeixinProcessMessage(readFileSync(file, "utf8")) };
  });
  if (mode === "--check") { console.log("WEIXIN_DIRECT_PATCH_COMPATIBLE"); return; }
  mkdirSync(backupDir, { mode: 0o700 });
  for (const change of changes) copyFileSync(change.file, join(backupDir, change.relative.endsWith(".ts") ? "process-message.ts" : "process-message.js"));
  for (const change of changes) writeFileSync(change.file, change.content, "utf8");
  console.log("WEIXIN_DIRECT_PATCH_INSTALLED");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
