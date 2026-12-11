// 微信插件鉴权后的直连入口：原文只交给 Navi，不再通过外层模型调用 shell。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "dotenv";
import { createDirectMessageJournal, DirectMessageJournalError } from "./direct-message-journal.js";
const UNCERTAIN_REPLY = "这次请求的结果暂时无法确认，请先查询日程，避免重复提交。";
const BUSY_REPLY = "当前请求较多，请稍后再试。";
// 限量保存已计算回执；发送失败时只重发回执，不重复执行日历操作。
export function createDirectWeixinBridge(options) {
    const url = new URL(options.url);
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
        throw new Error("Navi 直连只允许本机 HTTP 地址。");
    }
    if (!options.secret)
        throw new Error("Navi 直连缺少入口密钥。");
    const maxEntries = positiveInteger(options.maxEntries, 512);
    const ttlMs = positiveInteger(options.ttlMs, 86_400_000);
    const timeoutMs = positiveInteger(options.timeoutMs, 120_000);
    const now = options.now || Date.now;
    const fetchImpl = options.fetch || globalThis.fetch;
    if (options.journalPath !== undefined && !options.journalPath.trim())
        throw new Error("消息记录文件路径不能为空。");
    const journal = options.journalPath ? createDirectMessageJournal({ path: options.journalPath, maxEntries, ttlMs, now }) : undefined;
    const records = new Map();
    return async (input) => {
        if (!input.accountId || !input.senderId || input.messageId === undefined || input.messageId === null || String(input.messageId).trim() === "") {
            throw new Error("微信消息缺少稳定标识，未执行日历操作。");
        }
        const started = now();
        const key = createHash("sha256").update(JSON.stringify([input.accountId, input.senderId, String(input.messageId)])).digest("hex");
        for (const [id, item] of records)
            if (!item.task && started - item.createdAt >= ttlMs)
                records.delete(id);
        const existing = records.get(key);
        if (existing?.task)
            return existing.task;
        if (existing?.sent)
            return;
        if (!existing && records.size >= maxEntries) {
            const oldest = [...records].find(([, item]) => !item.task);
            if (oldest)
                records.delete(oldest[0]);
            else {
                await input.send(BUSY_REPLY);
                return;
            }
        }
        const record = existing || { createdAt: started, sent: false };
        records.set(key, record);
        // 延后一拍启动，确保并发同消息先看到共享任务。
        record.task = Promise.resolve().then(async () => {
            let outcome = "sent";
            try {
                const saved = journal ? await journal.prepare(key) : undefined;
                if (journal && !saved) {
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
                    // 中断留下的 processing 无法判断是否已写入，只发送核对提示，绝不重跑。
                    record.reply = saved.record.status === "reply_ready" ? saved.record.reply : UNCERTAIN_REPLY;
                    if (saved.record.status === "processing")
                        outcome = "unconfirmed";
                }
                if (record.reply === undefined) {
                    const controller = new AbortController();
                    let timer;
                    try {
                        const request = (async () => {
                            const response = await fetchImpl(url, {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({
                                    text: input.text, messageId: `weixin:${key}`, requestId: `direct:${key}`, secret: options.secret,
                                    ...(input.mediaPath && input.mediaType ? { media: { path: input.mediaPath, type: input.mediaType } } : {}),
                                }),
                                signal: controller.signal,
                            });
                            if (!response.ok)
                                throw new Error("Navi 入口暂不可用。");
                            const body = await response.json();
                            if (typeof body?.ok !== "boolean" || typeof body?.reply !== "string" || !body.reply || body.reply.length > 32_000) {
                                throw new Error("Navi 入口响应不合法。");
                            }
                            return body.reply.split(options.secret).join("[redacted]");
                        })();
                        record.reply = await Promise.race([
                            request,
                            new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, timeoutMs); }),
                        ]);
                    }
                    catch {
                        // 请求可能已写入日历，不能因超时或响应丢失再次发起同一操作。
                        record.reply = UNCERTAIN_REPLY;
                        outcome = "unconfirmed";
                    }
                    finally {
                        if (timer)
                            clearTimeout(timer);
                    }
                }
                if (journal && saved?.record.status !== "reply_ready")
                    await journal.update(key, "reply_ready", record.reply);
                await input.send(record.reply);
                if (journal) {
                    await journal.update(key, "sent");
                    // 恢复旧记录后从发送确认时刻计算保留期，避免刚恢复就再次过期。
                    record.createdAt = now();
                }
                record.sent = true;
            }
            catch (error) {
                if (error instanceof DirectMessageJournalError) {
                    outcome = "journal_failed";
                    throw error;
                }
                outcome = "delivery_failed";
                throw new Error("微信回执发送失败，日历请求不会自动重跑。");
            }
            finally {
                record.task = undefined;
                options.log?.({ event: "navi_direct", elapsedMs: now() - started, outcome });
            }
        });
        return record.task;
    };
}
let productionBridge;
// 插件仅在配对鉴权通过后调用；配置只读一次，不在日志中输出密钥或用户消息。
export async function handleDirectWeixinMessage(input) {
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
function positiveInteger(value, fallback) {
    const resolved = value ?? fallback;
    if (!Number.isInteger(resolved) || resolved <= 0 || resolved > 2_147_483_647)
        throw new Error("直连资源上限必须是有效正整数。");
    return resolved;
}
