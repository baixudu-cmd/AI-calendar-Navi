// 微信插件鉴权后的直连入口：原文只交给 Navi，不再通过外层模型调用 shell。
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "dotenv";
import { createDirectMessageJournal, directReplyKey, DirectMessageJournalError, validDirectReplyRoute, type DirectReplyRoute } from "./direct-message-journal.js";

export type DirectMessage = {
  accountId: string;
  senderId: string;
  messageId: string | number;
  text: string;
  mediaPath?: string;
  mediaType?: string;
  deliveryContextToken?: string;
  send: (reply: string, route?: DirectReplyRoute) => Promise<unknown>;
};

export type DirectBridgeOptions = {
  url: string;
  secret: string;
  fetch?: typeof globalThis.fetch;
  statusFetch?: typeof globalThis.fetch;
  uncertainReply?: string;
  timeoutMs?: number;
  maxEntries?: number;
  ttlMs?: number;
  journalPath?: string;
  now?: () => number;
  sendRetryWait?: (ms: number) => Promise<void>;
  log?: (record: { event: string; elapsedMs: number; outcome: string }) => void;
};

const UNCERTAIN_REPLY = "这次请求的结果暂时无法确认，请先查询日程，避免重复提交。";
const BUSY_REPLY = "当前请求较多，请稍后再试。";
const SEND_RETRY_MS = [250, 1000];

// 只有调用发送接口之前报告的明确失败可以撤销领取并补发。
function confirmedNotSent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "WECHAT_REPLY_CONFIRMED_UNSENT";
}

// 限量保存已计算回执；发送失败时只重发回执，不重复执行日历操作。
export function createDirectWeixinBridge(options: DirectBridgeOptions) {
  const url = new URL(options.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("Navi 直连只允许本机 HTTP 地址。");
  }
  if (!options.secret) throw new Error("Navi 直连缺少入口密钥。");
  const maxEntries = positiveInteger(options.maxEntries, 512);
  const ttlMs = positiveInteger(options.ttlMs, 86_400_000);
  const timeoutMs = positiveInteger(options.timeoutMs, 120_000);
  const now = options.now || Date.now;
  const uncertainReply = options.uncertainReply || UNCERTAIN_REPLY;
  const fetchImpl = options.fetch || globalThis.fetch;
  if (options.journalPath !== undefined && !options.journalPath.trim()) throw new Error("消息记录文件路径不能为空。");
  const journal = options.journalPath ? createDirectMessageJournal({ path: options.journalPath, maxEntries, ttlMs, now }) : undefined;
  const records = new Map<string, { createdAt: number; reply?: string; sent: boolean; task?: Promise<void> }>();

  async function handle(input: DirectMessage, readyOnly = false): Promise<void> {
    if (!input.accountId || !input.senderId || input.messageId === undefined || input.messageId === null || String(input.messageId).trim() === "") {
      throw new Error("微信消息缺少稳定标识，未执行日历操作。");
    }
    const started = now();
    const messageId = String(input.messageId);
    const key = directReplyKey(input.accountId, input.senderId, messageId);
    const inputRoute = input.deliveryContextToken === undefined ? undefined : {
      accountId: input.accountId, senderId: input.senderId, messageId, contextToken: input.deliveryContextToken,
    };
    if (inputRoute && (!journal || !validDirectReplyRoute(inputRoute))) throw new Error("微信缺少可核对的原消息路由。");
    for (const [id, item] of records) if (!item.task && started - item.createdAt >= ttlMs) records.delete(id);
    const existing = records.get(key);
    if (existing?.task) return existing.task;
    if (existing?.sent) return;
    if (!existing && records.size >= maxEntries) {
      const oldest = [...records].find(([, item]) => !item.task);
      if (oldest) records.delete(oldest[0]);
      else { await input.send(BUSY_REPLY); return; }
    }
    const record = existing || { createdAt: started, sent: false };
    records.set(key, record);
    // 延后一拍启动，确保并发同消息先看到共享任务。
    record.task = Promise.resolve().then(async () => {
      let outcome = "sent";
      try {
        const saved = journal ? await journal.prepare(key, inputRoute, readyOnly) : undefined;
        if (journal && !saved) {
          if (readyOnly) return;
          outcome = "busy";
          await input.send(BUSY_REPLY);
          return;
        }
        if (saved && !saved.isNew) {
          if (saved.record.status === "sent") {
            record.createdAt = saved.record.sentAt;
            record.sent = true;
            outcome = "duplicate";
            return;
          }
          if (saved.record.status === "sending" || inputRoute && saved.record.status === "reply_ready" && !saved.record.route) {
            outcome = "delivery_uncertain";
            return;
          }
          if (saved.record.status === "reply_ready") record.reply = saved.record.reply;
          // 已接入回执查询的入口可以恢复轮询，绝不重发写入请求。
          if (saved.record.status === "processing" && !options.statusFetch) {
            record.reply = uncertainReply;
            outcome = "unconfirmed";
          }
        }
        if (record.reply === undefined) {
          const controller = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const request = (async () => {
              const resumed = saved && !saved.isNew;
              const fetchReceipt = resumed ? options.statusFetch! : fetchImpl;
              const response = await fetchReceipt(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  text: input.text, messageId: `weixin:${key}`, requestId: `direct:${key}`, secret: options.secret,
                  ...(input.mediaPath && input.mediaType ? { media: { path: input.mediaPath, type: input.mediaType } } : {}),
                }),
                signal: controller.signal,
              });
              if (!response.ok) throw new Error("Navi 入口暂不可用。");
              const body = await response.json();
              if (options.statusFetch && typeof body?.ok === "boolean" && body?.delivery === "silent"
                && body.reply === "" && ["pending", "complete", "failed", "uncertain"].includes(body.status)) return "";
              if (typeof body?.ok !== "boolean" || typeof body?.reply !== "string" || !body.reply || body.reply.length > 32_000) {
                throw new Error("Navi 入口响应不合法。");
              }
              return body.reply.split(options.secret).join("[redacted]");
            })();
            record.reply = await Promise.race([
              request,
              new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, timeoutMs); }),
            ]);
          } catch {
            // 请求可能已写入日历，不能因超时或响应丢失再次发起同一操作。
            record.reply = uncertainReply;
            outcome = "unconfirmed";
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (record.reply === "") {
          if (journal) await journal.update(key, "silent");
          record.createdAt = now();
          record.sent = true;
          outcome = "merged";
          return;
        }
        const route = saved && "route" in saved.record && saved.record.route || inputRoute;
        if (journal && saved?.record.status !== "reply_ready") await journal.update(key, "reply_ready", record.reply!, route);
        if (journal && route) {
          // 在联网前落盘领取。请求或落盘中断都不得再次发送这条回执。
          for (let attempt = 0; ; attempt++) {
            await journal.update(key, "sending");
            try { await input.send(record.reply!, route); }
            catch (error) {
              if (!confirmedNotSent(error)) throw error;
              await journal.update(key, "not_sent", record.reply!, route);
              if (attempt >= SEND_RETRY_MS.length) throw error;
              await (options.sendRetryWait || delay)(SEND_RETRY_MS[attempt]);
              continue;
            }
            break;
          }
        } else await input.send(record.reply!);
        if (journal) {
          await journal.update(key, "sent");
          // 恢复旧记录后从发送确认时刻计算保留期，避免刚恢复就再次过期。
          record.createdAt = now();
        }
        record.sent = true;
      } catch (error) {
        if (error instanceof DirectMessageJournalError) {
          outcome = "journal_failed";
          throw error;
        }
        outcome = "delivery_failed";
        throw new Error("微信回执发送失败，日历请求不会自动重跑。");
      } finally {
        record.task = undefined;
        options.log?.({ event: "navi_direct", elapsedMs: now() - started, outcome });
      }
    });
    return record.task;
  }

  // 用同一入口领恢复记录，避免启动检查与微信重投同时发送一份回复。
  async function recover(accountId: string, send: (reply: string, route: DirectReplyRoute) => Promise<unknown>) {
    if (!journal) return;
    for (const route of await journal.recoverable(accountId)) {
      try {
        await handle({ ...route, text: "", deliveryContextToken: route.contextToken,
          send: (reply, address) => send(reply, address || route) }, true);
      } catch (error) {
        if (error instanceof DirectMessageJournalError) throw error;
      }
    }
  }

  return Object.assign((input: DirectMessage) => handle(input), { recover });
}

let productionBridge: ReturnType<typeof createDirectWeixinBridge> | undefined;

// 插件仅在配对鉴权通过后调用；配置只读一次，不在日志中输出密钥或用户消息。
export async function handleDirectWeixinMessage(input: DirectMessage): Promise<void> {
  if (!productionBridge) {
    const envPath = process.env.NAVI_DIRECT_ENV_FILE;
    const env = envPath ? parse(readFileSync(envPath, "utf8")) : process.env;
    productionBridge = createDirectWeixinBridge({
      url: process.env.NAVI_DIRECT_SHADOW_URL || "",
      secret: env.WECHAT_ENTRY_SECRET || "",
      journalPath: process.env.NAVI_DIRECT_JOURNAL_FILE || env.NAVI_DIRECT_JOURNAL_FILE,
      log: (record) => console.info(JSON.stringify(record)),
    });
  }
  return productionBridge(input);
}

// 配置必须是正整数，避免无界队列或溢出定时器。
function positiveInteger(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0 || resolved > 2_147_483_647) throw new Error("直连资源上限必须是有效正整数。");
  return resolved;
}
