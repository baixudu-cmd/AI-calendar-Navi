// Watchlist 温和拉回生命周期：只由早晚报入口推进，状态总览保持只读。

import type { SeedLiteItem, SeedLiteStore } from "../seed-lite/index.js";

export type AdvanceWatchlistPullbackInput = {
  seedStore?: SeedLiteStore;
  seedItems: SeedLiteItem[];
  today: string;
  preserveActive?: boolean;
};

// 过期待办每天最多记录一次。微信继续显示这些事项，由用户决定是否划掉。
export async function advanceWatchlistPullback(input: AdvanceWatchlistPullbackInput): Promise<SeedLiteItem[]> {
  if (!input.seedStore || !isDateText(input.today)) return input.seedItems;
  // 判断日期和写回进度必须读取同一份最新快照，不能把用户刚改的事项搁置。
  if (input.seedStore.updateLatest) {
    return input.seedStore.updateLatest(items => items.map(item => {
      if (!shouldAdvancePullback(item, input.today)) return item;
      if (!input.preserveActive && (item.pullbackCount || 0) >= 2) return { ...item, status: "shelved" };
      return { ...item, pullbackCount: (item.pullbackCount || 0) + 1, lastPullbackAt: input.today };
    }));
  }
  // 旧自定义 store 没有原子更新能力时，只展示最新事项，不冒险用旧判断修改它。
  return input.seedStore.list();
}

function shouldAdvancePullback(item: SeedLiteItem, today: string): boolean {
  // 重复事项的起始日期过期不代表整个系列已经过期。
  if (item.recurrence) return false;
  if (item.status === "shelved") return false;
  if (item.lastPullbackAt === today) return false;
  const targetDate = item.targetDate || parseReminderDate(item.reminderAt);
  return Boolean(targetDate && targetDate < today);
}

function parseReminderDate(value: string | undefined): string | undefined {
  const [date] = (value || "").trim().split(" ");
  return isDateText(date) ? date : undefined;
}

function isDateText(value: string | undefined): value is string {
  if (!value) return false;
  const [yearText, monthText, dayText] = value.split("-");
  if (!yearText || !monthText || !dayText || yearText.length !== 4 || monthText.length !== 2 || dayText.length !== 2) return false;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
