// 飞书HTTP故障经过真实客户端与受控入口验证，网络层和状态保存均使用替身，不调用真实服务。
import { describe, it, expect } from "vitest";
import { createFeishuCalendarClient } from "../src/calendar/feishu/client.js";
import { createControlledShadowRoute } from "../src/agent-api/controlled-shadow-route.js";
import { createShortTermStateStore } from "../src/state/index.js";

const now = "2026-10-31T08:00:00+08:00", day = "2026-11-02";
const action = { type: "create_event", event: { title: "合成HTTP事项", date: day, startTime: "14:00", endTime: "15:00" } };

// 每次请求记录方法，重启后沿用同一替身供应商来核对有没有第二次POST。
function fixture(firstStatus: number, failRead = false) {
  const state = createShortTermStateStore(), methods: string[] = [];
  let posts = 0, saved: any;
  const calendar = createFeishuCalendarClient({ config: { calendarId: "fixture_calendar", timezone: "Asia/Shanghai" }, tenantAccessToken: "fixture-only", transport: { request: async request => {
    methods.push(request.method);
    if (request.method === "GET") return failRead ? { status: firstStatus, body: { code: 999, msg: "合成读取失败" } } : { status: 200, body: { code: 0, data: { items: [], has_more: false } } };
    posts++;
    if (posts === 1) return { status: firstStatus, body: { code: 999, msg: "合成供应商错误" } };
    const body = request.body as any;
    return { status: 200, body: { code: 0, data: { event: { event_id: "created_after_known_rejection", summary: body.summary, start_time: body.start_time, end_time: body.end_time } } } };
  } } });
  const options = { expectedSecret: "fixture", state, calendar, now, decisionClient: { decide: async () => action }, saveInteractionState: async () => { saved = structuredClone(state.snapshot()); } };
  const route = createControlledShadowRoute(options);
  return { state, calendar, methods, route, snapshot: () => saved, get posts() { return posts; } };
}

describe("创建HTTP结果未知", () => {
  it.each([500, 502, 504, 408])("HTTP%s保留未知创建回执，重启后的原消息不能重放", async status => {
    const f = fixture(status), messageId = "http_unknown_" + status;
    const result = await f.route({ secret: "fixture", messageId, text: "下周一14点合成HTTP事项，15点结束" });
    expect(result).toMatchObject({ ok: false, calendarChanged: true });
    expect(f.state.snapshot().turn_receipts?.[0].status).toBe("uncertain");
    expect(f.posts).toBe(1);
    const reopened = createControlledShadowRoute({ expectedSecret: "fixture", state: createShortTermStateStore(f.snapshot()), calendar: f.calendar, now, decisionClient: { decide: async () => action } });
    expect((await reopened({ secret: "fixture", messageId, text: "原消息重投" })).actionType).toBe("rejected");
    expect(f.posts).toBe(1);
  });

  it.each([400, 403])("HTTP%s明确拒绝不标成未知写入，同消息允许重试", async status => {
    const f = fixture(status), messageId = "http_rejected_" + status;
    const first = await f.route({ secret: "fixture", messageId, text: "下周一14点合成HTTP事项，15点结束" });
    expect(first.ok).toBe(false);
    expect(first.calendarChanged).not.toBe(true);
    expect(f.state.snapshot().turn_receipts).toBeUndefined();
    expect((await f.route({ secret: "fixture", messageId, text: "下周一14点合成HTTP事项，15点结束" })).ok).toBe(true);
    expect(f.posts).toBe(2);
  });

  it("创建HTTP429保留原拒绝与重试规则，不自动重发POST", async () => {
    const f = fixture(429);
    const result = await f.calendar.createEvent(action.event);
    expect(result).toMatchObject({ ok: false, code: "api_error" });
    expect(f.posts).toBe(1);
  });

  it("读取HTTP503失败时还未提交创建，不生成未知写入记录", async () => {
    const f = fixture(503, true);
    const result = await f.route({ secret: "fixture", messageId: "read_503", text: "下周一14点合成HTTP事项，15点结束" });
    expect(result.ok).toBe(false);
    expect(result.calendarChanged).not.toBe(true);
    expect(f.posts).toBe(0);
    expect(f.state.snapshot().turn_receipts).toBeUndefined();
  });
});
