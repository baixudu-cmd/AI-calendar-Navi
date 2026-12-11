// 日报模块：生成早晚日报，并把日报序号映射回真实日程 ID。

import type { CalendarAdapter } from "../calendar/action-executor.js";
import { hasCompleteCalendarList } from "../calendar/read-completeness.js";
import { listEvents } from "../calendar-api/index.js";
import type { CalendarAction } from "../contract/index.js";
import { buildSeedLiteStatePatch } from "../agent-api/todo-inbox.js";
import { formatBriefingEventLine, formatCalendarDateLabel, formatWechatBriefingAgenda } from "../reply/event-format.js";
import type { SeedLiteStore } from "../seed-lite/index.js";
import { buildStatusOverview } from "../status-overview/index.js";
import { briefingItemStateFromCalendarEvent } from "../state/calendar-event.js";
import type { ShortTermState, ShortTermStateStore } from "../state/index.js";
import { advanceWatchlistPullback } from "../watchlist-pullback/index.js";
import type { ReplyPresentation } from "../dialogue/reply-types.js";
import { rememberMobileTodoList } from '../watchlist-pullback/mobile-list.js';
import { selectEveningTodoReview, formatEveningTodoReview } from '../watchlist-pullback/evening-review.js';

export type ExecuteDailyBriefingInput = {
  briefingType: "morning" | "evening";
  date?: string;
  today: string;
  now?: string;
  timezone?: string;
  presentation?: ReplyPresentation;
  state: ShortTermStateStore;
  calendar: CalendarAdapter;
  seedStore?: SeedLiteStore;
};

export type BriefingResult = { ok: true; reply: string } | { ok: false; reply: string };
export type BriefingResolveResult = { ok: true; action: CalendarAction } | { ok: false; message: string };

// 执行早报或晚报；日期由调用方注入，不从用户原文推断。
export async function executeDailyBriefing(input: ExecuteDailyBriefingInput): Promise<BriefingResult> {
  const targetDate = input.date || (input.briefingType === "morning" ? input.today : addDays(input.today, 1));
  const listResult = await listEvents(input.calendar, { date: targetDate });

  if (!listResult.ok) return { ok: false, reply: `没有成功：${listResult.message}` };
  const listedSeedItems = input.seedStore ? await input.seedStore.list() : [];
  const seedItems = await advanceWatchlistPullback({ seedStore: input.seedStore, seedItems: listedSeedItems, today: input.today, preserveActive: input.presentation === 'wechat' });

  const numberedItems = listResult.data.map((event, index) => briefingItemStateFromCalendarEvent(event, index + 1, targetDate));
  input.state.update(buildSeedLiteStatePatch(seedItems, {
    briefing_items: numberedItems,
    recent_event_items: numberedItems,
  }));

  const title = `${input.briefingType === "morning" ? "早报" : "晚报"}｜${formatCalendarDateLabel(targetDate)}`;
  const watchlistSection = formatWatchlistSection(input.state.snapshot(), seedItems, input);
  if (input.presentation === 'wechat') {
    rememberMobileTodoList(input.state, seedItems, input);
    const agenda = formatWechatBriefingAgenda(listResult.data, targetDate, input.today, { ...input, completeCalendar: hasCompleteCalendarList(listResult) });
    const stale = input.briefingType === 'evening' && input.now
      ? selectEveningTodoReview(seedItems, { today: input.today, now: input.now, timezone: input.timezone }) : undefined;
    return { ok: true, reply: [`${title}\n${agenda}`, watchlistSection, stale && formatEveningTodoReview(stale)].filter(Boolean).join('\n\n') };
  }
  if (listResult.data.length === 0 && !watchlistSection) {
    return { ok: true, reply: `${title}\n这一天没有日程。` };
  }

  const lines = listResult.data.map((event, index) => formatBriefingEventLine(event, index + 1, targetDate, input));
  const sectionTitle = input.date ? "日程：" : input.briefingType === "morning" ? "今日日程：" : "明日日程：";
  const calendarSection = lines.length > 0 ? [sectionTitle, ...lines].join("\n") : "";
  return { ok: true, reply: [title, calendarSection, watchlistSection].filter(Boolean).join("\n") };
}

// 微信版直接显示总览，独立命令保留原早晚报分区标题。
function formatWatchlistSection(state: ShortTermState, seedItems: Awaited<ReturnType<SeedLiteStore["list"]>>, input: ExecuteDailyBriefingInput): string {
  const { today, now, presentation, timezone } = input;
  const overview = buildStatusOverview({ state: { ...state, ...buildSeedLiteStatePatch(seedItems) }, seedItems, today, now, presentation, timezone });
  if (overview === "现在我这里没有挂起的待处理事项。") return "";
  return presentation === 'wechat' ? overview : ["待处理工作台：", overview].join("\n");
}

// 把日报第 N 条修改解析成真实事件修改。
export function resolveBriefingItemUpdate(action: CalendarAction, state: ShortTermStateStore): BriefingResolveResult {
  if (action.type !== "update_event" || action.target.kind !== "briefing_item") {
    return { ok: true, action };
  }

  const itemNumber = action.target.itemNumber;
  const item = state.snapshot().briefing_items?.find((candidate) => candidate.itemNumber === itemNumber);
  if (!item) return { ok: false, message: `没有找到日报里的第 ${itemNumber} 条。` };

  const patch = fillPatchDateFromBriefingItem(action.patch, item.date);

  return {
    ok: true,
    action: { type: "update_event", target: { kind: "last_event", eventId: item.eventId }, patch },
  };
}

function fillPatchDateFromBriefingItem<T extends Extract<CalendarAction, { type: "update_event" }>["patch"]>(
  patch: T,
  date: string | undefined,
): T {
  if (!date || patch.date || (!patch.startTime && !patch.endTime)) return patch;
  return { ...patch, date };
}

// 当前只需要 YYYY-MM-DD 加一天，避免引入日期库。
function addDays(dateText: string, days: number): string {
  const [year, month, day] = dateText.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
