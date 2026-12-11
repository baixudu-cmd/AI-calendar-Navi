// P5 主动消息 runner：只读日历事实并生成可发送文本，不判断自然语言、不写日历。
import { buildSeedLiteStatePatch } from "../agent-api/todo-inbox.js";
import { formatCalendarDateLabel, formatCalendarEventLine } from "../reply/event-format.js";
import { buildStatusOverview } from "../status-overview/index.js";
import { advanceWatchlistPullback } from "../watchlist-pullback/index.js";
export { createFileProactiveMessageStore } from "./proactive-store.js";
// 运行一次主动消息生成；commit=true 时才写入去重状态。
export async function runProactiveBriefing(input) {
    if (input.mode === "reminder")
        return runReminder(input);
    if (input.commit && input.store.withRunLock)
        return input.store.withRunLock(() => runDailyBriefing(input));
    return runDailyBriefing(input);
}
// 创建内存去重 store，供测试和本地 smoke 使用。
export function createMemoryProactiveMessageStore(initialKeys = []) {
    const sent = new Set(initialKeys);
    return {
        async hasSent(key) {
            return sent.has(key);
        },
        async markSent(key) {
            sent.add(key);
        },
    };
}
// 生成简短报告，保持验证输出只含通过/失败和少量摘要。
export function formatProactiveBriefingReport(result) {
    const lines = [
        `Proactive briefing: ${result.ok ? "passed" : "failed"}`,
        `Mode: ${result.mode}`,
        `Sent: ${result.sent ? "yes" : "no"}`,
    ];
    if ("skippedReason" in result)
        lines.push(`Skipped: ${result.skippedReason}`);
    if ("deliveryMode" in result && result.deliveryMode)
        lines.push(`Delivery: ${result.deliveryMode}`);
    if ("key" in result && result.key)
        lines.push(`Key: ${result.key}`);
    lines.push(result.message);
    return lines.join("\n");
}
async function runDailyBriefing(input) {
    const targetDate = input.mode === "morning" ? input.today : addDays(input.today, 1);
    const key = `briefing:${input.mode}:${targetDate}`;
    if (await input.store.hasSent(key)) {
        return { ok: true, mode: input.mode, sent: false, skippedReason: "duplicate", key, message: "这条主动消息已经发送过。" };
    }
    const listed = await input.calendar.listEvents({ date: targetDate });
    if (!listed.ok)
        return { ok: false, mode: input.mode, sent: false, message: `没有发送成功：${listed.message}` };
    const events = sortEventsByStart(listed.data);
    const listedSeedItems = input.seedStore ? await input.seedStore.list() : [];
    const seedItems = await advanceWatchlistPullback({ seedStore: input.seedStore, seedItems: listedSeedItems, today: input.today });
    const watchlistSection = formatWatchlistSection(input.pendingState, seedItems, input.today, input.now);
    if (events.length === 0 && seedItems.length === 0 && !watchlistSection) {
        const message = input.mode === "morning"
            ? `早报｜${formatCalendarDateLabel(targetDate)}\n今天没有日程。`
            : `晚报｜${formatCalendarDateLabel(targetDate)}\n明天没有安排日程。`;
        const delivery = await deliverProactiveMessage(input, { key, message, mode: input.mode });
        if (!delivery.ok)
            return { ok: false, mode: input.mode, sent: false, deliveryMode: delivery.mode, message: `没有发送成功：${delivery.message}` };
        if (input.commit)
            await input.store.markSent(key);
        return { ok: true, mode: input.mode, sent: true, key, message, deliveryMode: delivery.mode };
    }
    const title = `${input.mode === "morning" ? "早报" : "晚报"}｜${formatCalendarDateLabel(targetDate)}`;
    const eventLines = events.length
        ? events.map((event, index) => formatCalendarEventLine(event, index + 1, { fallbackDate: targetDate }))
        : [input.mode === "morning" ? "今天没有日程。" : "明天没有安排日程。"];
    const message = [title, ...eventLines, watchlistSection].filter(Boolean).join("\n");
    const delivery = await deliverProactiveMessage(input, { key, message, mode: input.mode });
    if (!delivery.ok)
        return { ok: false, mode: input.mode, sent: false, deliveryMode: delivery.mode, message: `没有发送成功：${delivery.message}` };
    if (input.commit)
        await input.store.markSent(key);
    return { ok: true, mode: input.mode, sent: true, key, message, deliveryMode: delivery.mode };
}
function formatWatchlistSection(state, seedItems, today, now) {
    const overview = buildStatusOverview({ state: { ...(state || {}), ...buildSeedLiteStatePatch(seedItems) }, seedItems, today, now });
    if (overview === "现在我这里没有挂起的待处理事项。")
        return "";
    return overview;
}
async function runReminder(input) {
    void input;
    return {
        ok: true,
        mode: "reminder",
        sent: false,
        skippedReason: "no_events",
        message: "微信提醒由提醒队列 dispatcher 处理，旧主动提醒入口不发送。",
    };
}
async function deliverProactiveMessage(input, message) {
    if (!input.delivery)
        return { ok: true, mode: undefined, message: "delivery not configured" };
    return input.delivery.deliver(message);
}
function parseCalendarStart(startText) {
    const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(startText || "");
    if (!match)
        return Number.POSITIVE_INFINITY;
    const [, year, month, day, hour, minute] = match;
    return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00+08:00`);
}
function sortEventsByStart(events) {
    return [...events].sort((left, right) => parseCalendarStart(left.start) - parseCalendarStart(right.start));
}
function addDays(dateText, days) {
    const [year, month, day] = dateText.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}
