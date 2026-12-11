// P5 主动消息 runner：只读日历事实并生成可发送文本，不判断自然语言、不写日历。

import { buildSeedLiteStatePatch } from "../agent-api/todo-inbox.js";
import { listEvents, type DeterministicCalendarAdapter } from "../calendar-api/index.js";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import { hasCompleteCalendarList } from "../calendar/read-completeness.js";
import { formatBriefingEventLine, formatCalendarDateLabel, formatWechatBriefingAgenda } from "../reply/event-format.js";
import type { SeedLiteItem, SeedLiteStore } from "../seed-lite/index.js";
import { buildStatusOverview } from "../status-overview/index.js";
import type { ShortTermState } from "../state/index.js";
import { advanceWatchlistPullback } from "../watchlist-pullback/index.js";
import { formatEveningTodoReview, selectEveningTodoReview } from "../watchlist-pullback/evening-review.js";
import { mobileTodoSnapshot, type MobileTodoView } from "../watchlist-pullback/mobile-list.js";
import type { ProactiveDelivery, ProactiveDeliveryMode } from "./proactive-delivery.js";
export { createFileProactiveMessageStore } from "./proactive-store.js";

export type ProactiveMode = "morning" | "evening" | "reminder";

export type ProactiveMessageStore = {
  hasSent(key: string): Promise<boolean>;
  markSent(key: string): Promise<void>;
  withRunLock?<T>(run: () => Promise<T>): Promise<T>;
};

export type ProactiveBriefingInput = {
  mode: ProactiveMode;
  today: string;
  now: string;
  timezone?: string;
  calendar: DeterministicCalendarAdapter;
  store: ProactiveMessageStore;
  commit?: boolean;
  delivery?: ProactiveDelivery;
  seedStore?: SeedLiteStore;
  pendingState?: ShortTermState;
  presentation?: 'wechat' | 'standalone';
  reminderLeadMinutes?: number;
};

export type ProactiveBriefingResult =
  | {
      ok: true;
      mode: ProactiveMode;
      sent: true;
      key: string;
      message: string;
      deliveryMode?: ProactiveDeliveryMode;
      todoList?: MobileTodoView;
      eveningReviewId?: string;
    }
  | {
      ok: true;
      mode: ProactiveMode;
      sent: false;
      key?: string;
      skippedReason: "duplicate" | "no_events";
      message: string;
    }
  | {
      ok: false;
      mode: ProactiveMode;
      sent: false;
      message: string;
      deliveryMode?: ProactiveDeliveryMode;
    };

// 运行一次主动消息生成；commit=true 时才写入去重状态。
export async function runProactiveBriefing(input: ProactiveBriefingInput): Promise<ProactiveBriefingResult> {
  if (input.mode === "reminder") return runReminder(input);
  if (input.commit && input.store.withRunLock) return input.store.withRunLock(() => runDailyBriefing(input));
  return runDailyBriefing(input);
}

// 创建内存去重 store，供测试和本地 smoke 使用。
export function createMemoryProactiveMessageStore(initialKeys: string[] = []): ProactiveMessageStore {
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
export function formatProactiveBriefingReport(result: ProactiveBriefingResult): string {
  const lines = [
    `Proactive briefing: ${result.ok ? "passed" : "failed"}`,
    `Mode: ${result.mode}`,
    `Sent: ${result.sent ? "yes" : "no"}`,
  ];

  if ("skippedReason" in result) lines.push(`Skipped: ${result.skippedReason}`);
  if ("deliveryMode" in result && result.deliveryMode) lines.push(`Delivery: ${result.deliveryMode}`);
  if ("key" in result && result.key) lines.push(`Key: ${result.key}`);
  lines.push(result.message);
  return lines.join("\n");
}

async function runDailyBriefing(input: ProactiveBriefingInput): Promise<ProactiveBriefingResult> {
  const targetDate = input.mode === "morning" ? input.today : addDays(input.today, 1);
  const key = `briefing:${input.mode}:${targetDate}`;

  if (await input.store.hasSent(key)) {
    return { ok: true, mode: input.mode, sent: false, skippedReason: "duplicate", key, message: "这条主动消息已经发送过。" };
  }

  const query = { date: targetDate };
  const listed = input.presentation === 'wechat' ? await listEvents(input.calendar, query) : await input.calendar.listEvents(query);
  if (!listed.ok) return { ok: false, mode: input.mode, sent: false, message: `没有发送成功：${listed.message}` };
  const events = input.presentation === 'wechat' ? listed.data : sortEventsByStart(listed.data);
  const listedSeedItems = input.seedStore ? await input.seedStore.list() : [];
  const wechat = input.presentation === 'wechat';
  const seedItems = await advanceWatchlistPullback({
    seedStore: input.seedStore, seedItems: listedSeedItems, today: input.today, preserveActive: wechat,
  });
  const watchlistSection = formatWatchlistSection(input, seedItems);
  const todoList = wechat ? mobileTodoSnapshot(seedItems, input) : undefined;
  const review = wechat && input.mode === "evening" ? selectEveningTodoReview(seedItems, input) : undefined;
  const title = `${input.mode === "morning" ? "早报" : "晚报"}｜${formatCalendarDateLabel(targetDate)}`;
  const agenda = input.presentation === 'wechat' ? formatWechatBriefingAgenda(events, targetDate, input.today, { ...input, completeCalendar: hasCompleteCalendarList(listed) })
    : events.length ? events.map((event, index) => formatBriefingEventLine(event, index + 1, targetDate, input)).join('\n')
    : input.mode === 'morning' ? '今天没有日程。' : '明天没有安排日程。';
  const message = [`${title}\n${agenda}`, watchlistSection, review && formatEveningTodoReview(review)].filter(Boolean)
    .join(input.presentation === 'wechat' ? '\n\n' : '\n');
  const delivery = await deliverProactiveMessage(input, { key, message, mode: input.mode });
  if (!delivery.ok) return { ok: false, mode: input.mode, sent: false, deliveryMode: delivery.mode, message: `没有发送成功：${delivery.message}` };

  if (input.commit) await input.store.markSent(key);
  return {
    ok: true, mode: input.mode, sent: true, key, message, deliveryMode: delivery.mode,
    ...(todoList ? { todoList } : {}), ...(review ? { eveningReviewId: review.seedId } : {}),
  };
}

// 微信直接展示待补事项，独立入口继续提供原有报告分段。
function formatWatchlistSection(input:ProactiveBriefingInput, seedItems:SeedLiteItem[]):string {
  const overview = buildStatusOverview({
    state:{...(input.pendingState || {}),...buildSeedLiteStatePatch(seedItems)},seedItems,
    today:input.today,now:input.now,presentation:input.presentation,timezone:input.timezone,
  });
  if (overview === "现在我这里没有挂起的待处理事项。") return "";
  return input.presentation === 'wechat' ? overview : ["待处理工作台：", overview].join("\n");
}

async function runReminder(input: ProactiveBriefingInput): Promise<ProactiveBriefingResult> {
  void input;
  return {
    ok: true,
    mode: "reminder",
    sent: false,
    skippedReason: "no_events",
    message: "微信提醒由提醒队列 dispatcher 处理，旧主动提醒入口不发送。",
  };
}

async function deliverProactiveMessage(
  input: ProactiveBriefingInput,
  message: { key: string; message: string; mode: ProactiveMode },
) {
  if (!input.delivery) return { ok: true as const, mode: undefined, message: "delivery not configured" };
  return input.delivery.deliver(message);
}

function parseCalendarStart(startText: string | undefined): number {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(startText || "");
  if (!match) return Number.POSITIVE_INFINITY;
  const [, year, month, day, hour, minute] = match;
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00+08:00`);
}

function sortEventsByStart(events: FeishuCalendarEvent[]): FeishuCalendarEvent[] {
  return [...events].sort((left, right) => parseCalendarStart(left.start) - parseCalendarStart(right.start));
}

function addDays(dateText: string, days: number): string {
  const [year, month, day] = dateText.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
