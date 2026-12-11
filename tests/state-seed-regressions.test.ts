// 状态与 Seed 回归：检查字段往返和编号唯一性，文件存储使用独立临时目录验证真实锁与读取。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ShortTermState } from "../src/state/index.js";

const directories: string[] = [];

// 只清理本测试分配的临时目录，不接触用户状态文件。
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

// 使用真实临时文件，让文件锁、读取和原子替换都经过实际文件系统。
async function tempFile() {
  const directory = await mkdtemp(join(tmpdir(), "navi-state-seed-regression-"));
  directories.push(directory);
  return join(directory, "seed.json");
}

import { createShortTermStateStore } from "../src/state/index.js";
import { createFileSeedLiteStore, createMemorySeedLiteStore, createSeedLiteItem } from "../src/seed-lite/index.js";

const event = {
  title: "确认事项", date: "2026-09-11", startTime: "15:00",
  sourceIds: ["seed_existing"], reminderAtStart: true,
};

// 模拟状态更新、序列化及重新载入，确保白名单连续处理不会丢字段。
function roundTrip(value: Record<string, unknown>): ShortTermState {
  const store = createShortTermStateStore();
  store.update(value);
  return createShortTermStateStore(JSON.parse(JSON.stringify(store.snapshot()))).snapshot();
}

describe("confirmation state round-trip", () => {
  it.each([
    { type: "create_event" as const, event },
    { type: "create_events" as const, events: [event] },
    { type: "create_recurring_event" as const, event: { ...event, recurrence: { frequency: "daily" as const } } },
  ])("preserves sources and at-start reminder for $type", (action) => {
    const pending = { action, conflicts: [{ title: "已有事项", start: "2026-09-11 15:00" }] };
    expect(roundTrip({ pending_conflict: pending }).pending_conflict).toEqual(pending);
  });

  it("preserves the same fields in image drafts", () => {
    expect(roundTrip({ pending_image_draft: event }).pending_image_draft).toEqual(event);
  });

  it("keeps only distinct trimmed nonempty string sources", () => {
    const draft = roundTrip({ pending_image_draft: {
      ...event, sourceIds: [" seed_existing ", "", " ", 7, null, "seed_existing", "seed_other"],
    } }).pending_image_draft;
    expect(draft).toHaveProperty("sourceIds", ["seed_existing", "seed_other"]);
  });

  it.each(["seed_existing", ["", " ", null, 7]])("drops invalid source lists and reminder flags", (sourceIds) => {
    const draft = roundTrip({ pending_image_draft: { ...event, sourceIds, reminderAtStart: "true" } }).pending_image_draft;
    expect(draft).not.toHaveProperty("sourceIds");
    expect(draft).not.toHaveProperty("reminderAtStart");
  });
});

describe("Seed identifiers", () => {
  it("does not reuse an existing identifier after completion", async () => {
    const store = createMemorySeedLiteStore([{ seedId: "seed_1", title: "A" }, { seedId: "seed_2", title: "B" }]);
    await store.complete(["seed_1"]);
    const added = await store.add({ title: "C" });
    expect(added.seedId).not.toBe("seed_2");
    await store.complete([added.seedId]);
    expect(await store.list()).toEqual([{ seedId: "seed_2", title: "B" }]);
  });

  it("keeps all items and identifiers unique beyond the planning display limit", async () => {
    const store = createMemorySeedLiteStore();
    for (let index = 0; index < 23; index += 1) await store.add({ title: `item-${index}` });
    const items = await store.list();
    expect(items).toHaveLength(23);
    expect(new Set(items.map((item) => item.seedId)).size).toBe(23);
  });

  it("preserves existing identifiers across file store reopening", async () => {
    const path = await tempFile();
    await writeFile(path, JSON.stringify({ seedItems: [{ seedId: "seed_2", title: "B" }] }), "utf8");
    const added = await createFileSeedLiteStore(path).add({ title: "C" });
    const reopened = createFileSeedLiteStore(path);
    await reopened.update([added.seedId], { title: "C updated" });
    expect(await reopened.list()).toEqual([{ seedId: "seed_2", title: "B" }, { ...added, title: "C updated" }]);
  });

  it("treats only a missing file as an empty store", async () => {
    await expect(createFileSeedLiteStore(await tempFile()).list()).resolves.toEqual([]);
  });

  it("rejects malformed files without overwriting their contents", async () => {
    const path = await tempFile();
    await writeFile(path, "{broken", "utf8");
    const store = createFileSeedLiteStore(path);
    const expected = { message: "Seed Lite 文件读取失败，未更新记录。" };
    await expect(store.list()).rejects.toMatchObject(expected);
    await expect(store.add({ title: "C" })).rejects.toMatchObject(expected);
    await expect(store.update(["seed_2"], { title: "C updated" })).rejects.toMatchObject(expected);
    await expect(store.complete(["seed_2"])).rejects.toMatchObject(expected);
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  it("propagates read failures other than a missing file", async () => {
    const path = await tempFile();
    await mkdir(path);
    const store = createFileSeedLiteStore(path);
    await expect(store.list()).rejects.toMatchObject({ message: "Seed Lite 文件读取失败，未更新记录。" });
    await expect(store.add({ title: "C" })).rejects.toMatchObject({ message: "Seed Lite 文件读取失败，未更新记录。" });
  });

  it("ignores recycled legacy indexes when allocating a new identifier", () => {
    const first = createSeedLiteItem({ title: "A" }, 1);
    const second = createSeedLiteItem({ title: "B" }, 1);
    expect(second.seedId).not.toBe(first.seedId);
    expect(second.seedId).toMatch(/^seed_/);
  });
});
