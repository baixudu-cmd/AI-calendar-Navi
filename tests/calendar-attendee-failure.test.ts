// 事件创建成功后的个人日历同步失败：真实客户端经过内存HTTP替身和入口，保留事件、提醒与防重放。
import { describe, it, expect } from "vitest";
import { createFeishuCalendarClient } from "../src/calendar/feishu/client.js";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { createShortTermStateStore } from "../src/state/index.js";
import { createMemoryWechatReminderStore } from "../src/wechat-reminder/index.js";

const now = "2026-10-31T08:00:00+08:00", day = "2026-11-02";
const first = { title: "第一场合成事项", date: day, startTime: "14:00", endTime: "15:00" };
const second = { title: "第二场合成事项", date: day, startTime: "16:00", endTime: "17:00" };

// 供应商错误只留在替身，用户不应看到原始异常；GET返回真实内存事件用于后续核对。
function fixture(failure: "403" | "network" | "502", options: { batch?: boolean; rejectSecond?: boolean; reminderFailure?: boolean; confirmConflict?: boolean } = {}) {
  const events: any[] = [], state = createShortTermStateStore();
  const wechatReminderStore = createMemoryWechatReminderStore();
  if (options.reminderFailure) wechatReminderStore.addMany = async () => { throw Error("合成提醒存储失败"); };
  let attempts = 0, attendeeCalls = 0, saved: any, decisions = 0;
  const calendar = createFeishuCalendarClient({ config: { calendarId: "fixture_calendar", timezone: "Asia/Shanghai", defaultAttendeeOpenId: "fixture_person" }, tenantAccessToken: "fixture-only", transport: { request: async request => {
    if (request.method === "GET") return { status: 200, body: { code: 0, data: { items: structuredClone(events), has_more: false } } };
    if (request.path.endsWith("/attendees")) {
      attendeeCalls++;
      if (failure === "network") throw Error("fixture-provider-private-token");
      return { status: Number(failure), body: { code: 999, msg: "fixture-provider-private-token" } };
    }
    attempts++;
    if (options.rejectSecond && attempts === 2) return { status: 403, body: { code: 999, msg: "第二项明确拒绝" } };
    const body = request.body as any, event = { event_id: "created_" + attempts, summary: body.summary, start_time: body.start_time, end_time: body.end_time };
    events.push(event);
    return { status: 200, body: { code: 0, data: { event } } };
  } } });
  if (options.confirmConflict) state.update({ pending_conflict: { action: { type: "create_event", event: first }, conflicts: [{ title: "已知占用", start: day + " 14:00" }] } });
  const action = options.confirmConflict ? { type: "confirm_create", confirmed: true } : options.batch ? { type: "create_events", events: [first, second] } : { type: "create_event", event: first };
  const route = createControlledShadowRoute({ expectedSecret: "fixture", state, calendar, wechatReminderStore, now, saveInteractionState: async () => { saved = structuredClone(state.snapshot()); }, decisionClient: { decide: async () => { decisions++; return action; } } });
  return { state, events, calendar, wechatReminderStore, route, action, saved: () => saved, get attempts() { return attempts; }, get attendeeCalls() { return attendeeCalls; }, get decisions() { return decisions; } };
}

describe("已创建事件保留个人日历同步警告", () => {
  it.each(["403", "network", "502"] as const)("参与人%s失败时创建仍成功，真实事件和提醒保存且重启不重放", async failure => {
    const f = fixture(failure), messageId = "attendee_" + failure;
    const result = await f.route({ secret: "fixture", messageId, text: "下周一14点第一场合成事项，15点结束" });
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(result.reply).toContain(first.title);
    expect(result.reply).toContain("个人日历");
    expect(result.reply).toContain("核对");
    expect(result.postWriteWarning).toContain("个人日历");
    expect(result.reply).not.toContain("fixture-provider-private-token");
    expect(f.events).toHaveLength(1);
    expect(f.state.snapshot().last_event?.eventId).toBe("created_1");
    expect(await f.wechatReminderStore.list()).toMatchObject([{ eventId: "created_1", title: first.title, start: day + " 14:00" }]);
    expect(f.state.snapshot().turn_receipts?.[0].status).toBe("complete");
    const reopened = createControlledShadowRoute({ expectedSecret: "fixture", state: createShortTermStateStore(f.saved()), calendar: f.calendar, now, decisionClient: { decide: async () => f.action } });
    expect((await reopened({ secret: "fixture", messageId, text: "原消息重投" })).actionType).toBe("rejected");
    expect(f.attempts).toBe(1);
    expect(f.attendeeCalls).toBe(1);
  });

  it.each(["403", "network", "502"] as const)("批量创建遇到参与人%s失败仍保留两场和汇总警告", async failure => {
    const f = fixture(failure, { batch: true });
    const result = await f.route({ secret: "fixture", messageId: "batch_" + failure, text: "下周一14点第一场合成事项15点结束，16点第二场合成事项17点结束" });
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.events).toHaveLength(2);
    expect(f.attempts).toBe(2);
    expect(result.reply).toContain(first.title);
    expect(result.reply).toContain(second.title);
    expect(result.postWriteWarning).toContain("个人日历");
    expect((result.reply.match(/个人日历/g) || []).length).toBe(1);
    expect(await f.wechatReminderStore.list()).toHaveLength(2);
  });

  it("后续事件明确拒绝时保留前一项已创建事实及其同步警告", async () => {
    const f = fixture("403", { batch: true, rejectSecond: true });
    const result = await f.route({ secret: "fixture", messageId: "partial_batch", text: "下周一14点第一场合成事项15点结束，16点第二场合成事项17点结束" });
    expect(result).toMatchObject({ ok: false, calendarChanged: true });
    expect(f.events).toHaveLength(1);
    expect(result.reply).toContain(first.title);
    expect(result.reply).toContain(second.title);
    expect(result.postWriteWarning).toContain("个人日历");
    expect(await f.wechatReminderStore.list()).toHaveLength(1);
  });

  it("个人同步和微信提醒同步的警告合并，两条都不能被覆盖", async () => {
    const f = fixture("network", { reminderFailure: true });
    const result = await f.route({ secret: "fixture", messageId: "both_warnings", text: "下周一14点第一场合成事项，15点结束" });
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(result.postWriteWarning).toContain("个人日历");
    expect(result.postWriteWarning).toContain("微信提醒同步");
    expect(result.reply).toContain("个人日历");
    expect(result.reply).toContain("微信提醒同步");
    expect(f.events).toHaveLength(1);
  });

  it("确认冲突后仍保留创建事实、提醒与个人同步警告", async () => {
    const f = fixture("403", { confirmConflict: true });
    const result = await f.route({ secret: "fixture", messageId: "confirmed_attendee", text: "确认继续创建" });
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.events).toHaveLength(1);
    expect(f.state.snapshot().pending_conflict).toBeUndefined();
    expect(result.postWriteWarning).toContain("个人日历");
    expect(await f.wechatReminderStore.list()).toHaveLength(1);
  });
});
