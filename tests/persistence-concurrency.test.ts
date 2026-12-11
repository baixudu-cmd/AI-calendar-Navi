// 持久化并发回归：使用临时文件检查 Memory Dream、Seed 和早晚报的交叉写入。

import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { consolidateMemoryDream, createFileMemoryDreamStore, createMemoryMemoryDreamStore, type MemoryDreamStore } from "../src/memory-dream/index.js";
import { lock } from "proper-lockfile";
import { createFileSeedLiteStore, createMemorySeedLiteStore, type SeedLiteItem } from "../src/seed-lite/index.js";
import { advanceWatchlistPullback } from "../src/watchlist-pullback/index.js";

const directories: string[] = [];
const children: ChildProcess[] = [];
const now = "2026-10-08T04:00:00.000Z";

// 仅清理本测试创建的临时目录和子进程。
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill();
      await exited;
    }
  }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

// 为每个测试分配独立路径，文件可以尚不存在。
async function tempFile() {
  const directory = await mkdtemp(join(tmpdir(), "navi-persistence-concurrency-"));
  directories.push(directory);
  return join(directory, "state.json");
}

// 构造无需外部服务的交互记录。
function observation(requestId: string) {
  return { observedAt: "2026-10-08T01:00:00.000Z", requestId, actionType: "create_event", ok: true, reply: "测试记录" };
}

// 等待全部子进程准备好，再同时发起文件写入，并核对退出状态。
async function runWorkers(filePath: string, mode: "seed" | "memory") {
  const workers = ["a", "b"].map((prefix) => {
    const child = fork(fileURLToPath(new URL("./fixtures/persistence-worker.ts", import.meta.url)), [filePath, mode, prefix], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (data) => { stderr += String(data); });
    const ready = new Promise<void>((resolve, reject) => {
      child.once("message", () => resolve());
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`子进程提前退出 ${code}: ${stderr}`)));
    });
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`子进程失败 ${code}: ${stderr}`)));
    });
    // 提前接住启动失败，最终仍由下方等待传播错误。
    void done.catch(() => undefined);
    return { child, ready, done };
  });
  await Promise.all(workers.map((worker) => worker.ready));
  workers.forEach((worker) => worker.child.send("start"));
  await Promise.all(workers.map((worker) => worker.done));
}

describe("Seed 文件并发", () => {
  it("保留不同实例同时新增的全部事项", async () => {
    const filePath = await tempFile();
    const stores = Array.from({ length: 6 }, () => createFileSeedLiteStore(filePath));
    await Promise.all(stores.map((store, index) => store.add({ title: `事项${index}` })));
    expect((await stores[0].list()).map((item) => item.title).sort()).toEqual(Array.from({ length: 6 }, (_, index) => `事项${index}`));
  });

  it("并发新增同名事项返回相同编号", async () => {
    const filePath = await tempFile();
    const items = await Promise.all(Array.from({ length: 4 }, () => createFileSeedLiteStore(filePath).add({ title: "同一事项" })));
    expect(new Set(items.map((item) => item.seedId)).size).toBe(1);
    expect(await createFileSeedLiteStore(filePath).list()).toHaveLength(1);
  });

  it("早晚报写回不会覆盖新增、提醒修改或复活已完成事项", async () => {
    const filePath = await tempFile();
    const store = createFileSeedLiteStore(filePath);
    const overdue = await store.add({ title: "过期事项", targetDate: "2026-10-07" });
    const completed = await store.add({ title: "已完成事项" });
    const seedItems = await store.list();
    await Promise.all([
      advanceWatchlistPullback({ seedStore: createFileSeedLiteStore(filePath), seedItems, today: "2026-10-08" }),
      createFileSeedLiteStore(filePath).update([overdue.seedId], { reminderAt: "2026-10-09 14:00" }),
      createFileSeedLiteStore(filePath).complete([completed.seedId]),
      createFileSeedLiteStore(filePath).add({ title: "新增事项" }),
    ]);
    const items = await store.list();
    expect(items).toHaveLength(2);
    expect(items).toContainEqual(expect.objectContaining({ seedId: overdue.seedId, pullbackCount: 1, lastPullbackAt: "2026-10-08", reminderAt: "2026-10-09 14:00" }));
    expect(items.some((item) => item.title === "新增事项")).toBe(true);
    expect(items.some((item) => item.seedId === completed.seedId)).toBe(false);
  });

  it("不同进程写同一文件时不丢事项", async () => {
    const filePath = await tempFile();
    await runWorkers(filePath, "seed");
    expect((await createFileSeedLiteStore(filePath).list()).map((item) => item.title).sort()).toEqual(["a_0", "a_1", "a_2", "b_0", "b_1", "b_2"]);
  }, 15000);

  it("真实文件重新打开后保留旧编号和新增事项编号", async () => {
    const filePath = await tempFile();
    await writeFile(filePath, JSON.stringify({ seedItems: [{ seedId: "seed_2", title: "旧事项" }] }), "utf8");
    const added = await createFileSeedLiteStore(filePath).add({ title: "新事项" });
    const reopened = createFileSeedLiteStore(filePath);
    await reopened.update([added.seedId], { title: "修改后的事项" });
    expect(await reopened.list()).toEqual([{ seedId: "seed_2", title: "旧事项" }, { ...added, title: "修改后的事项" }]);
  });

  it("加锁后保留已有二十条事项和并发新增事项", async () => {
    const filePath = await tempFile();
    await writeFile(filePath, JSON.stringify({ seedItems: Array.from({ length: 20 }, (_, index) => ({ seedId: `old_${index}`, title: `旧事项${index}` })) }), "utf8");
    await Promise.all([createFileSeedLiteStore(filePath).add({ title: "新增甲" }), createFileSeedLiteStore(filePath).add({ title: "新增乙" })]);
    const items = await createFileSeedLiteStore(filePath).list();
    expect(items).toHaveLength(22);
    expect(items.map((item) => item.title)).toEqual(expect.arrayContaining(["新增甲", "新增乙"]));
    expect(items.map((item) => item.seedId)).toEqual(expect.arrayContaining(Array.from({ length: 20 }, (_, index) => `old_${index}`)));
    expect(new Set(items.map((item) => item.seedId)).size).toBe(22);
  });

  it("并发写入期间读取的文件始终可解析", async () => {
    const filePath = await tempFile();
    const store = createFileSeedLiteStore(filePath);
    await store.add({ title: "初始事项", sourceText: "长内容".repeat(10000) });
    let finished = false;
    const writing = (async () => {
      try {
        for (let index = 0; index < 8; index += 1) await store.add({ title: `事项${index}`, sourceText: "长内容".repeat(10000) });
      } finally {
        finished = true;
      }
    })();
    try {
      while (!finished) JSON.parse(await readFile(filePath, "utf8"));
    } finally {
      await writing;
    }
    expect((await readdir(directories.at(-1)!)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("Seed 最新快照事务", () => {
  for (const kind of ["file", "memory"] as const) {
    it(`${kind}：回调读取最新日期、状态以及新增和完成结果`, async () => {
      const store = kind === "file" ? createFileSeedLiteStore(await tempFile()) : createMemorySeedLiteStore();
      const item = await store.add({ title: "旧事项", targetDate: "2026-10-07" });
      const removed = await store.add({ title: "待完成事项" });
      await store.update([item.seedId], { status: "shelved" });
      const old = await store.list();
      await store.update([item.seedId], { targetDate: "2026-10-09", status: "active" });
      await store.complete([removed.seedId]);
      const added = await store.add({ title: "新事项" });

      expect(typeof store.updateLatest).toBe("function");
      const next = await store.updateLatest!((items) => {
        expect(items).toEqual([{ ...item, targetDate: "2026-10-09" }, added]);
        expect(items).not.toEqual(old);
        return items.map((current) => current.targetDate && current.targetDate < "2026-10-08"
          ? { ...current, status: "shelved" as const }
          : current);
      });
      expect(next).toEqual([{ ...item, targetDate: "2026-10-09" }, added]);
      expect(await store.list()).toEqual(next);
    });

    it(`${kind}：沿用原字段清洗规则处理回调结果`, async () => {
      const store = kind === "file" ? createFileSeedLiteStore(await tempFile()) : createMemorySeedLiteStore();
      const item = await store.add({ title: "测试事项", reminderAt: "2026-10-09 14:00" });
      expect(typeof store.updateLatest).toBe("function");
      const next = await store.updateLatest!((items) => [
        { ...items[0], startTime: "25:99", status: "active", pullbackCount: -1, lastPullbackAt: "bad", unknownField: "删除" },
        { seedId: "", title: "无效事项" },
      ] as unknown as SeedLiteItem[]);
      expect(next).toEqual([item]);
      expect(await store.list()).toEqual([item]);
    });

    it(`${kind}：回调修改输入后报错也不提交，随后仍可更新`, async () => {
      const store = kind === "file" ? createFileSeedLiteStore(await tempFile()) : createMemorySeedLiteStore();
      const item = await store.add({ title: "测试事项" });
      expect(typeof store.updateLatest).toBe("function");
      await expect(store.updateLatest!((items) => {
        items[0].title = "不应保存";
        throw new Error("测试事务失败");
      })).rejects.toThrow("测试事务失败");
      expect(await store.list()).toEqual([item]);
      await store.updateLatest!((items) => items.map((current) => ({ ...current, title: "更新成功" })));
      expect(await store.list()).toEqual([{ ...item, title: "更新成功" }]);
    });

    it(`${kind}：回调输入和返回列表不会泄漏存储引用`, async () => {
      const store = kind === "file" ? createFileSeedLiteStore(await tempFile()) : createMemorySeedLiteStore();
      const item = await store.add({ title: "重复事项", recurrence: { frequency: "weekly", byWeekday: ["MO"] } });
      let captured: SeedLiteItem[] = [];
      expect(typeof store.updateLatest).toBe("function");
      const next = await store.updateLatest!((items) => {
        captured = items;
        return items;
      });
      captured[0].title = "修改输入引用";
      if (captured[0].recurrence?.frequency === "weekly") captured[0].recurrence.byWeekday.push("TU");
      next[0].title = "修改返回引用";
      if (next[0].recurrence?.frequency === "weekly") next[0].recurrence.byWeekday.push("WE");
      expect(await store.list()).toEqual([item]);
    });
  }

  it("文件事务等待已有锁后才读取最新内容", async () => {
    const filePath = await tempFile();
    const store = createFileSeedLiteStore(filePath);
    const item = await store.add({ title: "旧标题", targetDate: "2026-10-07" });
    expect(typeof store.updateLatest).toBe("function");
    const release = await lock(filePath, { realpath: false });
    let invoked = false;
    let pending: Promise<SeedLiteItem[]> | undefined;
    try {
      pending = store.updateLatest!((items) => {
        invoked = true;
        expect(items).toEqual([{ ...item, title: "锁内的新标题", targetDate: "2026-10-09" }]);
        return items.map((current) => ({ ...current, pullbackCount: 1 }));
      });
      void pending.catch(() => undefined);
      // 模拟另一位持锁写者：先写入新数据，再释放同一把锁。
      await writeFile(filePath, JSON.stringify({ seedItems: [{ ...item, title: "锁内的新标题", targetDate: "2026-10-09" }] }), "utf8");
      expect(invoked).toBe(false);
    } finally {
      await release();
      if (pending) await pending;
    }
    expect(invoked).toBe(true);
    expect(await store.list()).toEqual([{ ...item, title: "锁内的新标题", targetDate: "2026-10-09", pullbackCount: 1 }]);
  });

  it("文件事务读取损坏记录时报错，不调用回调或覆盖文件", async () => {
    const filePath = await tempFile();
    await writeFile(filePath, "{broken", "utf8");
    const store = createFileSeedLiteStore(filePath);
    expect(typeof store.updateLatest).toBe("function");
    let invoked = false;
    await expect(store.updateLatest!((items) => {
      invoked = true;
      return items;
    })).rejects.toMatchObject({ message: "Seed Lite 文件读取失败，未更新记录。" });
    expect(invoked).toBe(false);
    expect(await readFile(filePath, "utf8")).toBe("{broken");
    expect(await readdir(directories.at(-1)!)).toEqual(["state.json"]);
  });
});

describe("Memory Dream 整理并发", () => {
  for (const kind of ["file", "memory"] as const) {
    it(`${kind}：读取 Seed 期间新增的记录不会被整理覆盖`, async () => {
      const store = kind === "file" ? createFileMemoryDreamStore(await tempFile()) : createMemoryMemoryDreamStore();
      await store.addObservation(observation("before"));
      const seedStore = {
        ...createMemorySeedLiteStore(),
        async list() {
          await store.addObservation(observation("during"));
          return [];
        },
      };
      await consolidateMemoryDream({ store, seedStore, now });
      expect((await store.load()).observations.map((item) => item.requestId)).toEqual(["before", "during"]);
    });
  }

  it("两个整理任务保留各自的条目和运行记录", async () => {
    const filePath = await tempFile();
    let arrivals = 0;
    let open!: () => void;
    const barrier = new Promise<void>((resolve) => { open = resolve; });
    // 两个任务都读到各自 Seed 后放行，复现旧实现读到同一记忆快照的窗口。
    const run = (title: string, runAt: string) => consolidateMemoryDream({
      store: createFileMemoryDreamStore(filePath), now: runAt,
      seedStore: {
        ...createMemorySeedLiteStore(),
        async list() {
          arrivals += 1;
          if (arrivals === 2) open();
          await barrier;
          return [{ seedId: title, title }];
        },
      },
    });
    await Promise.all([run("事项甲", now), run("事项乙", "2026-10-08T04:01:00.000Z")]);
    const snapshot = await createFileMemoryDreamStore(filePath).load();
    expect(snapshot.dreamRuns).toHaveLength(2);
    expect(snapshot.entries.filter((entry) => entry.kind === "pending_note").map((entry) => entry.summary).sort()).toEqual(["待推进：事项乙", "待推进：事项甲"].sort());
  });

  it("不同进程追加记录和整理时保留所有写入", async () => {
    const filePath = await tempFile();
    await runWorkers(filePath, "memory");
    const snapshot = await createFileMemoryDreamStore(filePath).load();
    expect(snapshot.observations).toHaveLength(6);
    expect(new Set(snapshot.observations.map((item) => item.requestId)).size).toBe(6);
    expect(snapshot.dreamRuns).toHaveLength(6);
  }, 15000);

  it("仍支持仅提供旧接口的自定义 store", async () => {
    const memory = createMemoryMemoryDreamStore();
    const legacy: MemoryDreamStore = { load: memory.load, save: memory.save, addObservation: memory.addObservation };
    await legacy.addObservation(observation("legacy"));
    const result = await consolidateMemoryDream({ store: legacy, now });
    expect(result.observationCount).toBe(1);
    expect((await legacy.load()).dreamRuns).toHaveLength(1);
  });

  it("整理计算报错后不写入快照并释放锁", async () => {
    const store = createFileMemoryDreamStore(await tempFile());
    await store.addObservation(observation("before"));
    const before = await store.load();
    await expect(store.update!((snapshot) => {
      snapshot.observations = [];
      throw new Error("测试计算失败");
    })).rejects.toThrow("测试计算失败");
    expect(await store.load()).toEqual(before);
    await store.addObservation(observation("after"));
    expect((await store.load()).observations.map((item) => item.requestId)).toEqual(["before", "after"]);
  });
});

describe("文件锁恢复与错误", () => {
  for (const kind of ["seed", "memory"] as const) {
    it(`${kind}：恢复崩溃进程留下的过期锁`, async () => {
      const filePath = await tempFile();
      await mkdir(`${filePath}.lock`);
      await utimes(`${filePath}.lock`, new Date(0), new Date(0));
      if (kind === "seed") await createFileSeedLiteStore(filePath).add({ title: "新事项" });
      else await createFileMemoryDreamStore(filePath).addObservation(observation("recovered"));
      expect(await readdir(directories.at(-1)!)).toEqual(["state.json"]);
    });

    it(`${kind}：损坏文件报错并释放锁，修复后可以继续写入`, async () => {
      const filePath = await tempFile();
      await writeFile(filePath, "{broken", "utf8");
      const write = () => kind === "seed"
        ? createFileSeedLiteStore(filePath).add({ title: "新事项" })
        : createFileMemoryDreamStore(filePath).addObservation(observation("repaired"));
      await expect(write()).rejects.toThrow();
      expect(await readFile(filePath, "utf8")).toBe("{broken");
      expect(await readdir(directories.at(-1)!)).toEqual(["state.json"]);
      await writeFile(filePath, JSON.stringify(kind === "seed" ? { seedItems: [] } : { observations: [], entries: [], dreamRuns: [] }), "utf8");
      await write();
      expect(JSON.parse(await readFile(filePath, "utf8"))).toBeTruthy();
    });
  }
});
