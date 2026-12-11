// 过期拉回回归：重复提醒不能因系列起始日期已过而被自动搁置。
import { expect, it } from "vitest";
import { advanceWatchlistPullback } from "../src/watchlist-pullback/index.js";
import { createMemorySeedLiteStore } from "../src/seed-lite/index.js";

it("keeps recurring reminders active after their starting date", async () => {
  const store = createMemorySeedLiteStore([{ seedId: "seed_recurring", title: "每日回顾", targetDate: "2026-09-01", startTime: "18:00", recurrence: { frequency: "daily" }, reminderAtStart: true, pullbackCount: 2 }]);
  await advanceWatchlistPullback({ seedStore: store, seedItems: await store.list(), today: "2026-09-11" });
  expect((await store.list())[0].status).not.toBe("shelved");
  expect((await store.list())[0].pullbackCount).toBe(2);
});

it("does not shelve an item after the user moved its date forward", async () => {
  const store = createMemorySeedLiteStore([{ seedId: "seed_item", title: "材料", targetDate: "2026-10-01", pullbackCount: 2 }]);
  const stale = await store.list();
  await store.update(["seed_item"], { targetDate: "2026-10-09" });
  const next = await advanceWatchlistPullback({ seedStore: store, seedItems: stale, today: "2026-10-08" });
  expect(next).toEqual([{ seedId: "seed_item", title: "材料", targetDate: "2026-10-09", pullbackCount: 2 }]);
});

it("does not advance the same date twice from two stale snapshots", async () => {
  const store = createMemorySeedLiteStore([{ seedId: "seed_item", title: "材料", targetDate: "2026-10-01" }]);
  const stale = await store.list();
  await advanceWatchlistPullback({ seedStore: store, seedItems: stale, today: "2026-10-08" });
  const next = await advanceWatchlistPullback({ seedStore: store, seedItems: stale, today: "2026-10-08" });
  expect(next[0].pullbackCount).toBe(1);
  expect(next[0].status).toBeUndefined();
});
