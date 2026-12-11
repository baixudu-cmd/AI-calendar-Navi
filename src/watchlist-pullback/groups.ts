// 待处理事项分组：收件箱显示、状态总览与编号解析共用相同分类和原始顺序。
import { isSeedLiteReminder, type SeedLiteItem } from "../seed-lite/index.js";

export const WATCHLIST_GROUPS = [
  { id: "pending_todo", label: "待推进" },
  { id: "pending_schedule", label: "待安排" },
  { id: "pending_reminder", label: "待提醒" },
] as const;
export type WatchlistGroup = typeof WATCHLIST_GROUPS[number]["id"];

// 各组保留存储顺序，避免显示顺序与执行顺序产生分歧。
export function filterWatchlistGroup(items: SeedLiteItem[], group: WatchlistGroup | "all"): SeedLiteItem[] {
  if (group === "all") return items;
  if (group === "pending_reminder") return items.filter(isSeedLiteReminder);
  if (group === "pending_schedule") return items.filter(item => !isSeedLiteReminder(item) && Boolean(item.targetDate));
  return items.filter(item => !isSeedLiteReminder(item) && !item.targetDate);
}
