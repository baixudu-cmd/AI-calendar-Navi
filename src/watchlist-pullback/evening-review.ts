// 晚报挑一件沉寂的待办征求用户意见，输入只来自实际保存的事项。
import { localToday } from '../reply/event-format.js';
import type { SeedLiteItem } from '../seed-lite/index.js';
import { reminderStartAt } from '../wechat-reminder/local-clock.js';

const DAY_MS = 86_400_000;
const IDLE_DAYS = 5;

type ReviewTime = { today: string; now: string; timezone?: string };

// 只看最近一次用户更新。生成早晚报产生的顺延记录不算用户操作。
function lastActivity(item: SeedLiteItem): number {
  return Math.max(Date.parse(item.createdAt || '') || 0, Date.parse(item.updatedAt || '') || 0);
}

// 已约好后续时间的事项仍有明确进展，跳过它和持续重复的事项。
function hasFuturePlan(item: SeedLiteItem, input: ReviewTime, now: number): boolean {
  return Boolean(item.recurrence || item.targetDate && item.targetDate >= input.today ||
    item.deadline && item.deadline >= input.today ||
    item.reminderAt && reminderStartAt(item.reminderAt, input.timezone) >= now);
}

// 每次最多挑一件，优先问最久未动的项。问过的待办等用户再次更新后才重新计算。
export function selectEveningTodoReview(items: SeedLiteItem[], input: ReviewTime): SeedLiteItem | undefined {
  const now = Date.parse(input.now);
  const today = Date.parse(input.today + 'T00:00:00Z');
  if (!Number.isFinite(now) || !Number.isFinite(today)) return;
  let oldest: SeedLiteItem | undefined;
  let oldestActivity = Number.POSITIVE_INFINITY;
  for (const item of items) {
    if (item.status === 'shelved' || hasFuturePlan(item, input, now)) continue;
    const activity = lastActivity(item);
    if (!activity || activity >= oldestActivity || Date.parse(item.lastEveningReviewAt || '') >= activity) continue;
    const localDate = localToday(new Date(activity).toISOString(), input.timezone);
    if (!localDate || today - Date.parse(localDate + 'T00:00:00Z') < IDLE_DAYS * DAY_MS) continue;
    oldest = item;
    oldestActivity = activity;
  }
  return oldest;
}

// 只复述事项标题，不把待办备注混进晚报问题。
export function formatEveningTodoReview(item: SeedLiteItem): string {
  return `「${item.title.trim().replace(/\s+/gu, ' ')}」有几天没动了。还要留着，还是先划掉？`;
}
