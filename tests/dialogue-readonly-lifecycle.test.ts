// 对话只读生命周期回归：使用合成挂起对象，验证查询与回应不取消确认，真实子步骤仍负责清理。
import { describe, it, expect } from "vitest";
import { createShortTermStateStore } from "../src/state/index.js";
import { expirePendingInteractionState } from "../src/state/lifecycle.js";
import type { CalendarAction } from "../src/contract/index.js";

// 各类挂起对象同时存在，防止只保住推荐却误清其他确认。
function fixture() {
  return createShortTermStateStore({
    pending_schedule: { date: "2026-11-02", options: [{ optionNumber: 1, items: [{ itemNumber: 1, title: "合成推荐", date: "2026-11-02", startTime: "09:00", endTime: "10:00", durationMinutes: 60 }] }] },
    pending_delete: { eventId: "fixture_old", title: "合成删除", source: "last_event" },
    pending_conflict: { action: { type: "create_event", event: { title: "合成冲突", date: "2026-11-02", startTime: "09:00" } }, conflicts: [{ title: "已有占用", start: "2026-11-02 09:00" }] },
    pending_image_draft: { title: "合成图片草案", date: "2026-11-02", startTime: "09:00" },
  });
}

describe("只读对话保留挂起对象", () => {
  it.each([
    { type: "review_agenda", date: "2026-11-02" },
    { type: "conversation_reply", kind: "acknowledge" },
    { type: "conversation_reply", kind: "discuss" },
    { type: "compose_turn", actions: [{ type: "list_events", date: "2026-11-02" }, { type: "review_agenda", date: "2026-11-02" }] },
  ] as CalendarAction[])("$type保留推荐、删除、冲突与图片草案", action => {
    const state = fixture(), before = state.snapshot();
    expirePendingInteractionState(state, action);
    expect(state.snapshot()).toEqual(before);
  });

  it("混合组合外壳不清理，真正创建子步骤仍清理无关确认", () => {
    const state = fixture(), before = state.snapshot();
    const create: CalendarAction = { type: "create_event", event: { title: "新事项", date: "2026-11-03", startTime: "11:00" } };
    expirePendingInteractionState(state, { type: "compose_turn", actions: [{ type: "review_agenda", date: "2026-11-02" }, create] });
    expect(state.snapshot()).toEqual(before);
    expirePendingInteractionState(state, { type: "review_agenda", date: "2026-11-02" });
    expect(state.snapshot()).toEqual(before);
    expirePendingInteractionState(state, create);
    expect(state.snapshot().pending_schedule).toBeUndefined();
    expect(state.snapshot().pending_delete).toBeUndefined();
    expect(state.snapshot().pending_conflict).toBeUndefined();
    expect(state.snapshot().pending_image_draft).toBeUndefined();
  });

  it("查询后仍可按原冲突确认继续，不误清与冲突并存的推荐", () => {
    const state = fixture(), before = state.snapshot();
    expirePendingInteractionState(state, { type: "review_agenda", date: "2026-11-02" });
    expirePendingInteractionState(state, { type: "confirm_create", confirmed: true });
    expect(state.snapshot().pending_conflict).toEqual(before.pending_conflict);
    expect(state.snapshot().pending_schedule).toEqual(before.pending_schedule);
    expect(state.snapshot().pending_delete).toBeUndefined();
    expect(state.snapshot().pending_image_draft).toBeUndefined();
  });
});
