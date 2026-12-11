// 会话恢复回归：验证追问草稿可恢复、损坏文件不覆盖、保存失败不改写日历结果。
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFileInteractionState } from "../src/state/file-store.js";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { createShortTermStateStore } from "../src/state/index.js";

// 每次使用独立临时目录，避免接触真实状态。
async function statePath() {
  return join(await mkdtemp(join(tmpdir(), "navi-interaction-")), "state.json");
}

describe("persistent interaction state", () => {
  it("restores a clarification and displayed event references after restart", async () => {
    const filename = await statePath();
    const first = await createFileInteractionState(filename);
    first.state.update({
      pending_clarification: { question: "fanyu 下午几点？", missing: ["startTime"], createDraft: { title: "fanyu", date: "2026-10-08" } },
      recent_event_items: [{ itemNumber: 1, eventId: "event-sally", title: "sally", date: "2026-10-08", startTime: "18:00" }],
    });
    await first.save();
    const restarted = await createFileInteractionState(filename);
    expect(restarted.state.snapshot()).toEqual(first.state.snapshot());
  });

  it("serializes queued snapshots without losing the newer progress", async () => {
    const filename = await statePath();
    const store = await createFileInteractionState(filename);
    store.state.update({ last_event: { eventId: "first", title: "旧事项" } });
    const first = store.save();
    store.state.update({ last_event: { eventId: "second", title: "新事项" } });
    await Promise.all([first, store.save()]);
    expect((await createFileInteractionState(filename)).state.snapshot().last_event?.eventId).toBe("second");
  });

  it.each(["not-json", "[]", "null"])("refuses corrupt state without replacing it: %s", async (content) => {
    const filename = await statePath();
    await writeFile(filename, content, "utf8");
    await expect(createFileInteractionState(filename)).rejects.toThrow("会话状态读取失败");
    expect(await readFile(filename, "utf8")).toBe(content);
  });

  it("filters unknown state keys when restoring", async () => {
    const filename = await statePath();
    await writeFile(filename, JSON.stringify({ version: 1, savedAt: Date.now(), state: { secret: "not-a-state-field", last_event: { eventId: "event", title: "事项" } } }), "utf8");
    expect((await createFileInteractionState(filename)).state.snapshot()).toEqual({ last_event: { eventId: "event", title: "事项" } });
  });

  it("preserves unresolved clarification after confirmation idle expiry", async () => {
    const filename = await statePath();
    const first = await createFileInteractionState(filename, { now: () => 1000, retentionMs: 100 });
    first.state.update({ pending_clarification: { question: "几点？", missing: ["startTime"], createDraft: { title: "旧会议", date: "2026-10-08" } } });
    await first.save();
    const restarted = await createFileInteractionState(filename, { now: () => 1100, retentionMs: 100 });
    expect(restarted.state.snapshot().pending_clarification?.createDraft?.title).toBe('旧会议');
    expect(restarted.state.snapshot().conversation_context?.confirmationExpiredAt).toBeTruthy();
  });

  it("keeps calendar success and deduplication when conversation saving fails after write-ahead persistence", async () => {
    const created = vi.fn(async () => ({ ok: true as const, data: { id: "event", title: "sally", start: "2026-10-08 18:00" } }));
    let saves = 0;
    const save = vi.fn(async () => { if (++saves > 1) throw new Error("disk unavailable"); });
    const decide=vi.fn(async () => ({ type: "create_event", event: { title: "sally", date: "2026-10-08", startTime: "18:00" } }));
    const route = createControlledShadowRoute({
      expectedSecret: "test", state: createShortTermStateStore(), saveInteractionState: save,
      decisionClient: { decide },
      calendar: {
        createEvent: created,
        listEvents: async () => ({ ok: true, data: [] }),
        updateEvent: async () => ({ ok: false, code: "api_error", message: "未使用" }),
        deleteEvent: async ({ eventId }) => ({ ok: true, data: { eventId } }),
      },
    });
    const request = { secret: "test", text: "周四晚上6点sally", messageId: "one" };
    const result = await route(request);
    expect(result.ok).toBe(true);
    expect(result.reply).toContain("已新增日程");
    expect(result.reply).toContain("对话进度未保存");
    const replay=await route(request);
    expect(replay).toMatchObject({ok:true,actionType:"replayed",reply:result.reply});
    expect(replay).not.toHaveProperty("calendarChanged");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(created).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(4);
  });

  it("expires an idle confirmation without restarting the service", async () => {
    let now = 1000;
    const store = await createFileInteractionState(await statePath(), { now: () => now, retentionMs: 100 });
    store.state.update({ pending_delete: { eventId: "event", title: "旧会议" }, recent_event_items: [{ itemNumber: 1, eventId: "event", title: "旧会议" }] });
    await store.save();
    now = 1100;
    expect(store.state.snapshot().pending_delete).toBeUndefined();
    expect(store.state.snapshot().recent_event_items).toBeUndefined();
    store.state.update({ last_event: { eventId: "new", title: "新会议" } });
    expect(store.state.snapshot().last_event).toEqual({ eventId: 'new', title: '新会议' });
  });

  it("preserves unresolved discussion while loading fresh seed items", async () => {
    let now = 1000;
    const store = await createFileInteractionState(await statePath(), { now: () => now, retentionMs: 100 });
    store.state.update({ pending_clarification: { question: "几点？", missing: ["startTime"], createDraft: { title: "旧会议" } } });
    await store.save();
    now = 1101;
    store.state.update({ seed_items: [{ seedId: "seed_current", title: "写邮件" }] });
    expect(store.state.snapshot().seed_items).toEqual([{ seedId: 'seed_current', title: '写邮件' }]);
    expect(store.state.snapshot().pending_clarification?.createDraft?.title).toBe('旧会议');
  });
});
