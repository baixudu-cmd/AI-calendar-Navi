// 早晚报的文件去重与会话接续检查，使用隔离文件和假发送器，不访问真实日历或微信。
import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { createFileProactiveMessageStore, runProactiveBriefing } from "../src/live/proactive-briefing.js";
import type { DeterministicCalendarAdapter } from "../src/calendar-api/index.js";

// 每个用例单独存储，避免复用发送记录。
async function filename() { return join(await mkdtemp(join(tmpdir(), "navi-briefing-")), "sent.json"); }

// 假日历只允许读取，误用写接口立即失败。
function calendar(): DeterministicCalendarAdapter {
  return {
    listEvents: async () => ({ ok: true, data: [] }),
    createEvent: async () => { throw new Error("不应创建日程"); },
    updateEvent: async () => { throw new Error("不应修改日程"); },
    deleteEvent: async () => { throw new Error("不应删除日程"); },
  };
}

describe("proactive persistence", () => {
  it("merges simultaneous morning and evening sent records from separate stores", async () => {
    const path = await filename();
    await Promise.all([
      createFileProactiveMessageStore(path).markSent("briefing:morning:2026-10-08"),
      createFileProactiveMessageStore(path).markSent("briefing:evening:2026-10-09"),
    ]);
    expect(JSON.parse(await readFile(path, "utf8")).sentKeys).toHaveLength(2);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("serializes the entire send across separate stores so concurrent runs send once", async () => {
    const path = await filename();
    const deliver = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return { ok: true as const, mode: "fake", message: "sent" };
    });
    const input = { mode: "morning" as const, today: "2026-10-08", now: "2026-10-08T08:30:00+08:00", calendar: calendar(), delivery: { deliver }, commit: true };
    const results = await Promise.all([
      runProactiveBriefing({ ...input, store: createFileProactiveMessageStore(path) }),
      runProactiveBriefing({ ...input, store: createFileProactiveMessageStore(path) }),
    ]);
    expect(results.filter(r => r.sent)).toHaveLength(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it.each(["{}", "null", '{"sentKeys":[5]}', "broken"])("refuses damaged sent records without delivery: %s", async content => {
    const path = await filename();
    await writeFile(path, content, "utf8");
    const deliver = vi.fn();
    await expect(runProactiveBriefing({ mode: "morning", today: "2026-10-08", now: "2026-10-08T08:30:00+08:00", calendar: calendar(), store: createFileProactiveMessageStore(path), delivery: { deliver }, commit: true })).rejects.toThrow("发送记录读取失败");
    expect(deliver).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe(content);
  });

  it("loads pending conversation for the briefing without changing its file", async () => {
    const path = await filename();
    const content = JSON.stringify({ version: 1, savedAt: Date.now(), state: { pending_clarification: { question: "下午几点？", missing: ["startTime"], createDraft: { title: "见 fanyu", date: "2026-10-08" } } } });
    await writeFile(path, content, "utf8");
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/live/proactive-briefing-cli.ts"], {
      cwd: process.cwd(), encoding: "utf8", env: {
        PATH: process.env.PATH, HOME: tmpdir(), NAVI_SHORT_TERM_STATE_FILE: path,
        PROACTIVE_TODAY: "2026-10-08", PROACTIVE_NOW: "2026-10-08T08:30:00+08:00",
        PROACTIVE_SEED_FILE: path + ".seed-missing", PROACTIVE_MODE: "morning",
        DOTENV_CONFIG_PATH: path + ".env-missing",
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("待补信息：见 fanyu");
    expect(await readFile(path, "utf8")).toBe(content);
  });
});
