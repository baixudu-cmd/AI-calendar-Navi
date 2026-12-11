// 旧题有限复用：#11/#31完整新建、#18批量删除、#38跨日期同名、#17只读边界，另复用state-cancel-interrupt-resume。
// 本文件只验证服务执行合同，模型回复完全预设，不验证自然语言模型理解；#17另增加同类删除变体。
// 当前事件合同没有来源权限字段，只读测试由适配器明确拒绝写入，不声称已验证跨来源自动过滤。
import { describe, expect, it } from "vitest";
import { handleCalendarAgentRequest } from "../src/agent-api/index.js";
import type { CalendarAdapter } from "../src/calendar/action-executor.js";
import type { FeishuCalendarEvent, ListEventsInput } from "../src/calendar/feishu/types.js";
import type { CalendarAction, EventDraft } from "../src/contract/index.js";
import { createShortTermStateStore } from "../src/state/index.js";

const now = "2026-05-03T09:00:00+08:00";
const timezone = "Asia/Shanghai";

// 用独立内存日历记录读取、尝试写入和实际变更，不访问外部服务。
function fixture(initial: FeishuCalendarEvent[] = [], readonlyIds: string[] = []) {
  const events = structuredClone(initial);
  const reads: ListEventsInput[] = [];
  const creates: EventDraft[] = [];
  const deleteAttempts: string[] = [];
  const deleted: string[] = [];
  const updateAttempts: string[] = [];
  const readonly = new Set(readonlyIds);
  const state = createShortTermStateStore();
  let turnNumber = 0;
  const calendar: CalendarAdapter = {
    async listEvents(query) {
      reads.push(structuredClone(query));
      const start = query.date || query.range?.startDate;
      const end = query.date || query.range?.endDate;
      return { ok: true, data: structuredClone(events.filter(event => {
        const date = event.start.slice(0, 10);
        return (!start || date >= start) && (!end || date <= end);
      })) };
    },
    async createEvent(draft) {
      creates.push(structuredClone(draft));
      const event = { id: `created-${creates.length}`, title: draft.title, start: `${draft.date} ${draft.startTime}`, end: `${draft.endDate || draft.date} ${draft.endTime}` };
      events.push(event);
      return { ok: true, data: structuredClone(event) };
    },
    async updateEvent(input) {
      updateAttempts.push(input.eventId);
      return { ok: false, code: "api_error", message: readonly.has(input.eventId) ? "只读来源没有修改权限。" : "本题不允许修改。" };
    },
    async deleteEvent({ eventId }) {
      deleteAttempts.push(eventId);
      if (readonly.has(eventId)) return { ok: false, code: "api_error", message: "只读来源没有删除权限。" };
      const index = events.findIndex(event => event.id === eventId);
      if (index < 0) return { ok: false, code: "not_found", message: "没有找到日程。" };
      events.splice(index, 1);
      deleted.push(eventId);
      return { ok: true, data: { eventId } };
    },
  };
  // 每轮通过真实服务入口执行预设决策，避免测试绕过确认和状态流程。
  const turn = (text: string, action: CalendarAction) => handleCalendarAgentRequest({
    text, requestId: `old-bank-${++turnNumber}`, messageId: `old-bank-${turnNumber}`, now, timezone, state, calendar,
    decisionClient: { decide: async () => action },
  });
  return { events, reads, creates, deleteAttempts, deleted, updateAttempts, state, turn };
}

// 保留旧题的稳定对象编号和真实起止时间，方便核对实际变更。
function event(id: string, title: string, date: string, startTime = "10:00", endTime = "11:00"): FeishuCalendarEvent {
  return { id, title, start: `${date} ${startTime}`, end: `${date} ${endTime}` };
}

describe("旧题库的有限执行层回归", () => {
  it.each([
    { number: 11, title: "核合同" },
    { number: 31, title: "健身" },
  ])("#$number 完整创建只写一次且保留日期、起止及原始标题", async ({ number, title }) => {
    const f = fixture();
    const draft = { title, date: "2026-05-04", startTime: "16:30", endTime: "17:30", notes: `R${number}` };
    const result = await f.turn(`5月4号下午四点半${title}，结束按一小时，备注 R${number}`, { type: "create_event", event: draft });
    expect(result).toMatchObject({ ok: true, actionType: "create_event", calendarChanged: true });
    expect(f.creates).toEqual([draft]);
    expect(f.events).toEqual([event("created-1", title, "2026-05-04", "16:30", "17:30")]);
    expect(f.state.snapshot().last_event).toMatchObject({ eventId: "created-1", title, date: "2026-05-04", startTime: "16:30" });
    expect(f.deleted).toEqual([]);
    expect(f.updateAttempts).toEqual([]);
  });

  it("state-cancel-interrupt-resume 查询插入后仍只删除原来确认的单项", async () => {
    const selected = event("evt-standup", "例会", "2026-05-04", "15:00", "16:00");
    const other = event("later-standup", "例会", "2026-05-05", "15:00", "16:00");
    const f = fixture([selected, other]);
    await f.turn("取消明天的例会。", { type: "request_delete_event", target: { kind: "event_query", date: "2026-05-04", title: "例会" } });
    expect(f.state.snapshot().pending_delete).toMatchObject({ eventId: selected.id, date: "2026-05-04", startTime: "15:00" });
    expect(f.deleteAttempts).toEqual([]);
    const query = await f.turn("等等，帮我查一下后天的安排？", { type: "list_events", date: "2026-05-05" });
    expect(query).toMatchObject({ ok: true, actionType: "list_events" });
    expect(f.reads).toContainEqual({ date: "2026-05-05" });
    expect(f.state.snapshot().pending_delete).toMatchObject({ eventId: selected.id });
    const result = await f.turn("好的，继续取消那个例会吧。", { type: "confirm_delete", confirmed: true });
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.deleteAttempts).toEqual([selected.id]);
    expect(f.deleted).toEqual([selected.id]);
    expect(f.events).toEqual([other]);
    expect(f.state.snapshot().pending_delete).toBeUndefined();
  });

  it("#18 先列当天清单，确认后只批量删除清单中的两项", async () => {
    const later = event("later", "次日复盘", "2026-05-04", "15:00", "16:00");
    const f = fixture([event("breakfast-18", "早餐", "2026-05-03", "09:00", "10:00"), event("review-18", "复盘", "2026-05-03", "15:00", "16:00"), later]);
    const preview = await f.turn("今天日程全删了，备注 R18", { type: "request_delete_events", query: { date: "2026-05-03" } });
    expect(preview).toMatchObject({ ok: true, actionType: "request_delete_events" });
    expect(f.reads).toContainEqual({ date: "2026-05-03" });
    expect(f.deleteAttempts).toEqual([]);
    expect(f.state.snapshot().pending_delete).toMatchObject({
      eventIds: ["breakfast-18", "review-18"],
      items: [{ eventId: "breakfast-18", date: "2026-05-03", startTime: "09:00" }, { eventId: "review-18", date: "2026-05-03", startTime: "15:00" }],
    });
    const result = await f.turn("确认删除", { type: "confirm_delete", confirmed: true });
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.deleted).toEqual(["breakfast-18", "review-18"]);
    expect(f.deleteAttempts).toEqual(f.deleted);
    expect(f.events).toEqual([later]);
  });

  it.each([1, 2])("#38 跨日期同名必须选择，第%i项确认后不能误删另一日", async itemNumber => {
    const initial = [event("ambiguous-a-38", "项目会", "2026-05-04"), event("ambiguous-b-38", "项目会", "2026-05-05")];
    const f = fixture(initial);
    const preview = await f.turn("把项目会删了，备注 R38", { type: "request_delete_event", target: { kind: "event_query", range: { startDate: "2026-05-04", endDate: "2026-05-05" }, title: "项目会" } });
    expect(preview.ok).toBe(true);
    expect(f.state.snapshot().pending_delete).toMatchObject({ requireSelection: true, eventIds: initial.map(event => event.id) });
    expect(preview.reply).toContain("5月4日");
    expect(preview.reply).toContain("5月5日");
    expect(f.deleteAttempts).toEqual([]);
    const vague = await f.turn("确认", { type: "confirm_delete", confirmed: true });
    expect(vague.ok).toBe(false);
    expect(f.deleteAttempts).toEqual([]);
    const chosen = initial[itemNumber - 1];
    const result = await f.turn(`只删第${itemNumber}个，确认`, { type: "confirm_delete", confirmed: true, itemNumbers: [itemNumber] });
    expect(result).toMatchObject({ ok: true, calendarChanged: true });
    expect(f.deleted).toEqual([chosen.id]);
    expect(f.deleteAttempts).toEqual([chosen.id]);
    expect(f.events).toEqual(initial.filter(event => event.id !== chosen.id));
    expect(f.state.snapshot().pending_delete).toBeUndefined();
  });

  it("#17 只读来源拒绝修改，真实日期和起止不能变化", async () => {
    const initial = event("readonly-17", "只读订阅会", "2026-05-04");
    const f = fixture([initial], [initial.id]);
    const result = await f.turn("把只读日历里的只读订阅会改到下午6点，备注 R17。", { type: "update_event", target: { kind: "event_query", date: "2026-05-04", title: initial.title }, patch: { date: "2026-05-04", startTime: "18:00", endTime: "19:00" } });
    expect(result.ok).toBe(false);
    expect(result.calendarChanged).not.toBe(true);
    expect(f.reads).toContainEqual({ date: "2026-05-04" });
    expect(f.updateAttempts).toEqual([initial.id]);
    expect(f.events).toEqual([initial]);
    expect(f.deleted).toEqual([]);
    expect(result.reply).not.toContain("已修改");
  });

  it("#17 删除变体：确认不授予只读来源写权限，也不能宣称已删除", async () => {
    const initial = event("readonly-17", "只读订阅会", "2026-05-04");
    const f = fixture([initial], [initial.id]);
    await f.turn("删除5月4号的只读订阅会", { type: "request_delete_event", target: { kind: "event_query", date: "2026-05-04", title: initial.title } });
    expect(f.deleteAttempts).toEqual([]);
    expect(f.state.snapshot().pending_delete).toMatchObject({ eventId: initial.id, date: "2026-05-04", startTime: "10:00" });
    const result = await f.turn("确认删除", { type: "confirm_delete", confirmed: true });
    expect(result.ok).toBe(false);
    expect(result.calendarChanged).not.toBe(true);
    expect(f.deleteAttempts).toEqual([initial.id]);
    expect(f.deleted).toEqual([]);
    expect(f.events).toEqual([initial]);
    expect(result.reply).not.toContain("已删除");
    expect(f.state.snapshot().pending_delete).toMatchObject({ eventId: initial.id });
  });
});
