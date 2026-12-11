// 审查复现：发送使用替身，文件读写只发生在本测试创建的临时目录。
import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  buildWechatReminderJobs,
  createFileWechatReminderStore,
  createMemoryWechatReminderStore,
  dispatchDueWechatReminders,
} from "../src/wechat-reminder/index.js";
import { createDryRunProactiveDelivery } from "../src/live/proactive-delivery.js";

const now = "2026-09-11T07:00:00Z";

// 构造已经到期的不同提醒，避免消息内容去重影响断言。
function job(id: string) {
  return buildWechatReminderJobs({ id, title: id, start: "2026-09-11 15:00" }, [45])[0];
}

// 返回模拟发送成功，不调用任何外部服务。
function success() {
  return { ok: true as const, mode: "wechat", message: "simulated" };
}

describe("review: reminder delivery and persistence risks", () => {
  it("keeps due reminders pending after dry-run", async () => {
    const store = createMemoryWechatReminderStore([job("A")]);
    const result = await dispatchDueWechatReminders({ store, now, delivery: createDryRunProactiveDelivery() });
    expect(result.sent).toBe(0);
    expect((await store.list())[0].status).toBe("pending");
  });

  it("retains configured default reminder leads", async () => {
    const store = createMemoryWechatReminderStore();
    await store.addMany(buildWechatReminderJobs({ id: "A", title: "A", start: "2026-09-11 15:00" }, [30, 10]));
    expect((await store.list()).map((item) => item.leadMinutes)).toEqual([30, 10]);
  });

  it("preserves a newly added job while another job is marked sent", async () => {
    const a = job("A");
    const filePath = join(await mkdtemp(join(tmpdir(), "navi-reminder-review-")), "reminders.json");
    await writeFile(filePath, JSON.stringify({ jobs: [a] }), "utf8");
    const store = createFileWechatReminderStore(filePath);
    const otherStore = createFileWechatReminderStore(filePath);
    await Promise.all([store.addMany([job("B")]), otherStore.markSent(a.jobId)]);
    expect((await store.list()).map((item) => item.eventId)).toContain("B");
  });

  it("sends a due job once when two dispatchers overlap", async () => {
    const store = createMemoryWechatReminderStore([job("A")]);
    const sent: string[] = [];
    const delivery = {
      async deliver(input: { key: string }) {
        sent.push(input.key);
        await Promise.resolve();
        return success();
      },
    };
    await Promise.all([
      dispatchDueWechatReminders({ store, now, delivery }),
      dispatchDueWechatReminders({ store, now, delivery }),
    ]);
    expect(sent).toHaveLength(1);
  });

  it("does not send a job canceled while an earlier job is being delivered", async () => {
    const a = job("A");
    const store = createMemoryWechatReminderStore([a, job("B")]);
    const sent: string[] = [];
    const delivery = {
      async deliver(input: { key: string }) {
        sent.push(input.key);
        if (input.key === a.jobId) await store.cancelForEvents(["B"]);
        return success();
      },
    };
    await dispatchDueWechatReminders({ store, now, delivery });
    expect(sent).toEqual([a.jobId]);
  });

  it("allows a later dispatch after the previous delivery throws", async () => {
    const store = createMemoryWechatReminderStore([job("A")]);
    await expect(dispatchDueWechatReminders({ store, now, delivery: { deliver: async () => { throw new Error("offline"); } } })).rejects.toThrow("offline");
    expect(await dispatchDueWechatReminders({ store, now, delivery: { deliver: async () => success() } })).toEqual({ ok: true, sent: 1, failed: 0 });
  });

  it("keeps configured forty-minute leads distinct from legacy migration", async () => {
    const store = createMemoryWechatReminderStore(buildWechatReminderJobs({ id: "A", title: "A", start: "2026-09-11 15:00" }, [40]));
    expect((await store.list())[0].leadMinutes).toBe(40);
  });

  it("recovers a stale writer lock without dropping reminders", async () => {
    const filePath = join(await mkdtemp(join(tmpdir(), "navi-reminder-lock-")), "reminders.json");
    const lockPath = `${filePath}.write.lock`;
    await mkdir(lockPath);
    await utimes(lockPath, new Date(0), new Date(0));
    const store = createFileWechatReminderStore(filePath);
    await store.addMany([job("A")]);
    expect(await store.list()).toHaveLength(1);
  });

  it("sends once across two separate dispatcher processes", async () => {
    const filePath = join(await mkdtemp(join(tmpdir(), "navi-reminder-process-")), "reminders.json");
    await createFileWechatReminderStore(filePath).addMany([job("A")]);
    const modulePath = new URL("../src/wechat-reminder/index.ts", import.meta.url).href;
    const source = `import {createFileWechatReminderStore,dispatchDueWechatReminders} from ${JSON.stringify(modulePath)}; void dispatchDueWechatReminders({store:createFileWechatReminderStore(${JSON.stringify(filePath)}),now:${JSON.stringify(now)},delivery:{deliver:async()=>{process.stdout.write("sent");await new Promise(r=>setTimeout(r,50));return {ok:true,mode:"wechat",message:"simulated"};}}});`;
    const run = () => promisify(execFile)(process.execPath, ["node_modules/tsx/dist/cli.mjs", "-e", source], { timeout: 10000 });
    const results = await Promise.all([run(), run()]);
    expect(results.map((result) => result.stdout).join("")).toBe("sent");
    expect((await createFileWechatReminderStore(filePath).list())[0].status).toBe("sent");
  });
});
