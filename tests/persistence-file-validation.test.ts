// 文件结构回归：损坏根结构必须阻止读改写，旧磁盘格式和内存部分初始化仍保持兼容。

import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consolidateMemoryDream, createFileMemoryDreamStore, createMemoryMemoryDreamStore } from "../src/memory-dream/index.js";
import { createFileSeedLiteStore, createMemorySeedLiteStore } from "../src/seed-lite/index.js";

const directories: string[] = [];
const seedError = "Seed Lite 文件读取失败，未更新记录。";
const memoryError = "Memory Dream 文件读取失败，未更新记录。";
const emptyMemory = { observations: [], entries: [], dreamRuns: [] };

// 只清理本测试创建的临时文件。
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

// 每项测试使用独立文件，错误文案不能包含路径或其中的敏感标记。
async function tempFile() {
  const directory = await mkdtemp(join(tmpdir(), "navi-file-validation-"));
  directories.push(directory);
  return join(directory, "private-marker.json");
}

// 构造独立测试记录，不接入外部服务。
function observation() {
  return { requestId: "test", observedAt: "2026-10-08T01:00:00.000Z", actionType: "create_event", ok: true, reply: "测试记录" };
}

describe("Seed 磁盘根结构校验", () => {
  it.each([
    "{}", "[]", "null", "17", '"private-marker"',
    '{"seedItems":null}', '{"seedItems":{}}', '{"seedItems":"private-marker"}',
    '{"seedItems":false}', '{"seedItems":17}', '{"items":[]}', "{private-marker",
  ])("损坏文件 %s 阻止读取及全部读改写，保留原内容", async (raw) => {
    const filePath = await tempFile();
    await writeFile(filePath, raw, "utf8");
    const store = createFileSeedLiteStore(filePath);
    let invoked = false;
    const operations = [
      () => store.list(),
      () => store.add({ title: "新事项" }),
      () => store.update(["seed_1"], { title: "新标题" }),
      () => store.complete(["seed_1"]),
      () => store.updateLatest!((items) => { invoked = true; return items; }),
    ];
    for (const run of operations) {
      await expect(run()).rejects.toMatchObject({ message: seedError });
      expect(await readFile(filePath, "utf8")).toBe(raw);
      expect(await readdir(dirname(filePath))).toEqual(["private-marker.json"]);
    }
    expect(invoked).toBe(false);
  });

  it("旧编号、可选字段和额外根字段仍可读取，沿用条目清洗", async () => {
    const filePath = await tempFile();
    const item = { seedId: "seed_1", title: "旧事项", sourceText: "旧来源" };
    const raw = JSON.stringify({ seedItems: [item, { seedId: "", title: "无效事项" }], extra: "旧扩展" });
    await writeFile(filePath, raw, "utf8");
    expect(await createFileSeedLiteStore(filePath).list()).toEqual([item]);
    expect(await readFile(filePath, "utf8")).toBe(raw);
  });

  it("合法空文件和不存在的文件仍允许首次新增", async () => {
    const filePath = await tempFile();
    const store = createFileSeedLiteStore(filePath);
    expect(await store.list()).toEqual([]);
    await store.add({ title: "首次事项" });
    await writeFile(filePath, '{"seedItems":[]}', "utf8");
    expect(await store.list()).toEqual([]);
    await store.add({ title: "空记录新增" });
    expect(await store.list()).toHaveLength(1);
  });

  it("Seed 读取失败时记忆整理也不提交", async () => {
    const filePath = await tempFile();
    await writeFile(filePath, "{}", "utf8");
    const memory = createMemoryMemoryDreamStore();
    await memory.addObservation(observation());
    const before = await memory.load();
    await expect(consolidateMemoryDream({ store: memory, seedStore: createFileSeedLiteStore(filePath) })).rejects.toMatchObject({ message: seedError });
    expect(await memory.load()).toEqual(before);
    expect(await readFile(filePath, "utf8")).toBe("{}");
  });
});

describe("Memory Dream 磁盘根结构校验", () => {
  it.each([
    "{}", "[]", "null", "17", '"private-marker"',
    ...["observations", "entries", "dreamRuns"].flatMap((key) => {
      const partial: Record<string, unknown> = { ...emptyMemory };
      delete partial[key];
      return [JSON.stringify(partial), ...[null, {}, "private-marker", false, 17].map((value) => JSON.stringify({ ...emptyMemory, [key]: value }))];
    }),
    '{"memoryEntries":[]}', "{private-marker",
  ])("损坏文件 %s 阻止读取、追加和整理，保留原内容", async (raw) => {
    const filePath = await tempFile();
    await writeFile(filePath, raw, "utf8");
    const store = createFileMemoryDreamStore(filePath);
    let invoked = false;
    const operations = [
      () => store.load(),
      () => store.addObservation(observation()),
      () => store.update!((snapshot) => { invoked = true; return snapshot; }),
      () => consolidateMemoryDream({ store }),
    ];
    for (const run of operations) {
      await expect(run()).rejects.toMatchObject({ message: memoryError });
      expect(await readFile(filePath, "utf8")).toBe(raw);
      expect(await readdir(dirname(filePath))).toEqual(["private-marker.json"]);
    }
    expect(invoked).toBe(false);
  });

  it("旧记录缺少可选字段及额外根字段仍能正常读取和整理", async () => {
    const filePath = await tempFile();
    await writeFile(filePath, JSON.stringify({ ...emptyMemory, observations: [observation()], extra: "旧扩展" }), "utf8");
    const store = createFileMemoryDreamStore(filePath);
    expect((await store.load()).observations[0]).toMatchObject(observation());
    await consolidateMemoryDream({ store, now: "2026-10-08T04:00:00.000Z" });
    const snapshot = await store.load();
    expect(snapshot.observations).toHaveLength(1);
    expect(snapshot.dreamRuns).toHaveLength(1);
  });

  it("合法空文件和不存在的文件仍允许首次追加", async () => {
    const filePath = await tempFile();
    const store = createFileMemoryDreamStore(filePath);
    expect(await store.load()).toEqual(emptyMemory);
    await store.addObservation(observation());
    await writeFile(filePath, JSON.stringify(emptyMemory), "utf8");
    expect(await store.load()).toEqual(emptyMemory);
    await store.addObservation(observation());
    expect((await store.load()).observations).toHaveLength(1);
  });
});

describe("文件读取错误及内存接口兼容", () => {
  for (const kind of ["seed", "memory"] as const) {
    it(`${kind}：非缺失文件的读取错误也只显示固定文案`, async () => {
      const filePath = await tempFile();
      await mkdir(filePath);
      const read = kind === "seed" ? () => createFileSeedLiteStore(filePath).list() : () => createFileMemoryDreamStore(filePath).load();
      await expect(read()).rejects.toMatchObject({ message: kind === "seed" ? seedError : memoryError });
    });
  }

  it("内存 store 仍接受空初始化和 Memory Dream 的部分初始化", async () => {
    expect(await createMemorySeedLiteStore().list()).toEqual([]);
    expect(await createMemoryMemoryDreamStore({}).load()).toEqual(emptyMemory);
    const memory = createMemoryMemoryDreamStore({ observations: [{ id: "old", ...observation() }] });
    expect(await memory.load()).toEqual({ ...emptyMemory, observations: [{ id: "old", ...observation() }] });
  });
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("持久化文件权限", () => {
  for (const kind of ["seed", "memory"] as const) {
    it(`${kind}：首次写入的文件为 0600，新建父目录为 0700`, async () => {
      const filePath = join(dirname(await tempFile()), "new-state", "state.json");
      if (kind === "seed") await createFileSeedLiteStore(filePath).add({ title: "私有事项" });
      else await createFileMemoryDreamStore(filePath).addObservation(observation());
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(filePath))).mode & 0o777).toBe(0o700);
    });

    it(`${kind}：多次替换后仍为 0600，既有目录权限不变`, async () => {
      const filePath = join(dirname(await tempFile()), "existing-state", "state.json");
      await mkdir(dirname(filePath), { mode: 0o750 });
      const directoryMode = (await stat(dirname(filePath))).mode & 0o777;
      await writeFile(filePath, JSON.stringify(kind === "seed" ? { seedItems: [] } : emptyMemory), { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (kind === "seed") {
        const store = createFileSeedLiteStore(filePath);
        await store.add({ title: "私有事项" });
        expect((await stat(filePath)).mode & 0o777).toBe(0o600);
        await store.updateLatest!((items) => items.map((item) => ({ ...item, title: "修改后的私有事项" })));
      } else {
        const store = createFileMemoryDreamStore(filePath);
        await store.addObservation(observation());
        expect((await stat(filePath)).mode & 0o777).toBe(0o600);
        await consolidateMemoryDream({ store });
      }
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(filePath))).mode & 0o777).toBe(directoryMode);
    });
  }
});
