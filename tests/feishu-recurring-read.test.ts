// 日期查询回归：用接口替身验证真实重复实例、分页完整性及容量边界，不读取凭据或真实日历。
import { describe, expect, it } from "vitest";
import { createFeishuCalendarClient } from "../src/calendar/feishu/client.js";
import { mapListEventsQuery } from "../src/calendar/feishu/mapper.js";
import type { FeishuTransportRequest, FeishuTransportResponse } from "../src/calendar/feishu/types.js";

const date = "2026-10-30", base = "/open-apis/calendar/v4/calendars/fixture/events";

// 飞书响应使用真实秒级时间形状，避免只比较测试代码里的请求字符串。
function event(id: string, day = date, time = "10:00", extra: Record<string, unknown> = {}) {
  const start = Date.parse(`${day}T${time}:00+08:00`) / 1000;
  return { event_id: id, summary: id, start_time: { timestamp: String(start), timezone: "Asia/Shanghai" }, end_time: { timestamp: String(start + 3600), timezone: "Asia/Shanghai" }, ...extra };
}

// 构造可明确判断是否完整的一页响应。
function page(items: Record<string, unknown>[], hasMore = false, token?: string): FeishuTransportResponse {
  return { status: 200, body: { code: 0, data: { items, has_more: hasMore, ...(token ? { page_token: token } : {}) } } };
}

// 所有读取都使用原 tenant 身份的内存 transport，不允许测试写入。
function fixture(reply: (request: FeishuTransportRequest, index: number) => FeishuTransportResponse) {
  const requests: FeishuTransportRequest[] = [];
  const client = createFeishuCalendarClient({ config: { calendarId: "fixture", timezone: "Asia/Shanghai" }, tenantAccessToken: "fixture-tenant-access", transport: { async request(request) { expect(request.method).toBe("GET"); requests.push(structuredClone(request)); return reply(request, requests.length); } } });
  return { client, requests };
}

describe("Feishu recurring range facts", () => {
  it("reads a later real instance instead of treating the series first instance as its only date", async () => {
    const master = event("series_0", "2026-10-01", "09:00", { recurrence: "FREQ=DAILY", free_busy_status: "free", location: { name: "会议室甲" } });
    const f = fixture(request => request.path === base ? page([master]) : page([event("series_1793322000", date, "09:00")]));
    const result = await f.client.listEvents({ date });
    expect(result).toMatchObject({ ok: true, data: [{ id: "series_1793322000", start: `${date} 09:00`, end: `${date} 10:00`, busy: false, location: "会议室甲" }] });
    if (result.ok) expect(result.data[0].recurrence).toBeUndefined();
    const range = mapListEventsQuery({ date });
    expect(f.requests[0].query).toEqual({ anchor_time: range.start_time, page_size: "500" });
    expect(f.requests[1].path).toBe(`${base}/series_0/instances`); expect(f.requests[1].query).toEqual({ ...range, page_size: "50" });
    expect(f.requests.every(request => request.tenantAccessToken === "fixture-tenant-access" && !request.path.includes("instance_view"))).toBe(true);
  });

  it("trusts the API result for an ended finite series and never invents a later occurrence", async () => {
    const f = fixture(request => request.path === base ? page([event("finite_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY;COUNT=3" })]) : page([]));
    await expect(f.client.listEvents({ date })).resolves.toEqual({ ok: true, data: [] }); expect(f.requests).toHaveLength(2);
  });

  it("filters cancelled exceptions from both instance results and list tombstones", async () => {
    const f = fixture(request => request.path === base ? page([event("series_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" }), { event_id: "instance_cancelled_by_list", status: "cancelled" }]) : page([event("instance_active"), event("instance_cancelled_by_list"), { event_id: "instance_cancelled", status: "cancelled" }]));
    const result = await f.client.listEvents({ date }); expect(result).toMatchObject({ ok: true, data: [{ id: "instance_active" }] }); if (result.ok) expect(result.data).toHaveLength(1);
  });

  it("pages through masters and instances while preserving each query and authentication", async () => {
    const f = fixture(request => {
      if (request.path === base) return request.query?.page_token ? page([event("one-off")]) : page([event("series_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" })], true, "masters-next");
      return request.query?.page_token ? page([event("instance_two", date, "13:00")]) : page([event("instance_one")], true, "instances-next");
    });
    const result = await f.client.listEvents({ range: { startDate: date, endDate: date } });
    expect(result.ok).toBe(true); if (result.ok) expect(result.data.map(item => item.id).sort()).toEqual(["instance_one", "instance_two", "one-off"]);
    expect(f.requests).toHaveLength(4);
    expect(f.requests[1]).toEqual({ ...f.requests[0], query: { ...f.requests[0].query, page_token: "masters-next" } });
    expect(f.requests[3]).toEqual({ ...f.requests[2], query: { ...f.requests[2].query, page_token: "instances-next" } });
  });

  it.each(["masters", "instances"])("rejects repeated page tokens for %s", async location => {
    const f = fixture(request => request.path === base ? location === "masters" ? page([], true, "loop") : page([event("series_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" })]) : page([], true, "loop"));
    await expect(f.client.listEvents({ date })).resolves.toMatchObject({ ok: false, code: "invalid_response", message: expect.stringContaining("重复") });
    expect(f.requests.length).toBe(location === "masters" ? 2 : 3);
  });

  it("does not report partial facts when an instance page fails", async () => {
    const f = fixture(request => request.path === base ? page([event("one-off"), event("series_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" })]) : request.query?.page_token ? { status: 503, body: { code: 999, msg: "fixture unavailable" } } : page([event("instance_one")], true, "next"));
    const result = await f.client.listEvents({ date }); expect(result).toMatchObject({ ok: false, code: "network_error" }); expect(Object.hasOwn(result, "data")).toBe(false);
  });

  it("filters future one-offs and adjacent boundaries but keeps genuine overnight overlaps", async () => {
    const f = fixture(() => page([event("future", "2026-11-01"), event("inside"), event("overnight", "2026-10-29", "23:30"), event("ends-at-start", "2026-10-29", "23:00"), { event_id: "all-day-ended", summary: "前一天全天", start_time: { date: "2026-10-29" }, end_time: { date: date } }]));
    const result = await f.client.listEvents({ date }); expect(result.ok).toBe(true); if (result.ok) expect(result.data.map(item => item.id)).toEqual(["inside", "overnight"]);
  });

  it("deduplicates the same exception from list and instances and keeps its actual changed time", async () => {
    const f = fixture(request => request.path === base ? page([event("series_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" }), event("exception_one", date, "14:00", { summary: "修改后的例外" })]) : page([event("exception_one", date, "10:00"), event("exception_one", date, "10:00")]));
    const result = await f.client.listEvents({ date }); expect(result).toMatchObject({ ok: true, data: [{ id: "exception_one", title: "修改后的例外", start: `${date} 14:00` }] }); if (result.ok) expect(result.data).toHaveLength(1);
  });

  it("fails closed if a pagination-completeness marker is missing or a page exceeds its requested size", async () => {
    for (const response of [{ status: 200, body: { code: 0, data: { items: [] } } }, page(Array.from({ length: 501 }, (_, index) => event(`too-many-${index}`)))]) {
      const f = fixture(() => response); await expect(f.client.listEvents({ date })).resolves.toMatchObject({ ok: false, code: "invalid_response" }); expect(f.requests).toHaveLength(1);
    }
  });

  it("stops at the page capacity limit rather than accepting a truncated list", async () => {
    const f = fixture((request, index) => page([], true, `page-${index}`));
    await expect(f.client.listEvents({ date })).resolves.toMatchObject({ ok: false, code: "invalid_response", message: expect.stringContaining("分页上限") }); expect(f.requests).toHaveLength(20);
  });

  it("bounds total calls across many recurring series and reports capacity exhaustion", async () => {
    const f = fixture(request => request.path === base ? request.query?.page_token ? page(Array.from({ length: 50 }, (_, index) => event(`series-${index + 50}_0`, "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" }))) : page(Array.from({ length: 50 }, (_, index) => event(`series-${index}_0`, "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" })), true, "masters-next") : page([]));
    await expect(f.client.listEvents({ date })).resolves.toMatchObject({ ok: false, code: "invalid_response", message: expect.stringContaining("请求过多") }); expect(f.requests).toHaveLength(100);
  });

  it("rejects incomplete active instances instead of borrowing the master first-instance time", async () => {
    const f = fixture(request => request.path === base ? page([event("series_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" })]) : page([{ event_id: "missing-times", summary: "不完整实例" }]));
    await expect(f.client.listEvents({ date })).resolves.toMatchObject({ ok: false, code: "invalid_response" });
  });

  it("keeps an accepted instance id alias separate from the inherited master event id", async () => {
    const instance: Record<string, unknown> = { ...event("unused") }; delete instance.event_id; instance.id = "instance-alias";
    const f = fixture(request => request.path === base ? page([event("series_0", "2026-10-01", "10:00", { recurrence: "FREQ=DAILY" })]) : page([instance]));
    const result = await f.client.listEvents({ date }); expect(result).toMatchObject({ ok: true, data: [{ id: "instance-alias" }] });
  });

  it("retains the old endpoint shape for callers without a date or range", async () => {
    const f = fixture(() => page([event("compatibility")]));
    await expect(f.client.listEvents({})).resolves.toMatchObject({ ok: true, data: [{ id: "compatibility" }] });
    expect(f.requests).toHaveLength(1); expect(f.requests[0].query).toEqual({});
  });
});
