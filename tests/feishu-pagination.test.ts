// 飞书分页测试：只注入内存响应，确认查询完整性和异常分页的停止条件。

import { describe, expect, it } from "vitest";
import { createFeishuCalendarClient } from "../src/calendar/feishu/client.js";
import type { FeishuTransport, FeishuTransportRequest } from "../src/calendar/feishu/types.js";

// 使用假配置组装客户端，所有请求都由测试替身处理。
function clientWith(transport: FeishuTransport) {
  return createFeishuCalendarClient({
    config: { calendarId: "fake", timezone: "Asia/Shanghai" },
    tenantAccessToken: "fake-token",
    transport,
  });
}

// 构造一页日程响应。
function page(id: string, hasMore: boolean, pageToken?: string) {
  return { status: 200, body: { code: 0, data: {
    items: [{ event_id: id, summary: id, start_time: { date: "2026-09-11", time: "10:00" }, end_time: { date: "2026-09-11", time: "11:00" } }],
    has_more: hasMore,
    ...(pageToken ? { page_token: pageToken } : {}),
  } } };
}

describe("Feishu pagination", () => {
  it("collects all pages while keeping the anchor and authentication", async () => {
    const requests: FeishuTransportRequest[] = [];
    const client = clientWith({ async request(request) {
      requests.push(request);
      return requests.length === 1 ? page("first", true, "next") : page("second", false);
    } });
    const result = await client.listEvents({ range: { startDate: "2026-09-11", endDate: "2026-09-12" } });
    expect(result).toMatchObject({ ok: true, data: [{ id: "first" }, { id: "second" }] });
    expect(requests).toHaveLength(2);
    expect(requests[0].query).toHaveProperty("anchor_time");
    expect(requests[0].query).not.toHaveProperty("start_time");
    expect(requests[0].query?.page_size).toBe("500");
    expect(requests[1]).toEqual({ ...requests[0], query: { ...requests[0].query, page_token: "next" } });
    expect(requests[1].tenantAccessToken).toBe("fake-token");
  });

  it("does not report an incomplete list as success when the next page fails", async () => {
    let count = 0;
    const client = clientWith({ async request() {
      count += 1;
      return count === 1 ? page("first", true, "next") : { status: 503, body: { code: 999, msg: "unavailable" } };
    } });
    expect(await client.listEvents({ date: "2026-09-11" })).toMatchObject({ ok: false, code: "network_error" });
    expect(count).toBe(2);
  });

  it.each([undefined, "loop"])("stops on a missing or repeated continuation token: %s", async (token) => {
    let count = 0;
    const client = clientWith({ async request() {
      count += 1;
      if (count > 3) throw new Error("分页未及时停止");
      return page("first", true, token);
    } });
    expect(await client.listEvents({ date: "2026-09-11" })).toMatchObject({ ok: false, code: "invalid_response" });
    expect(count).toBe(token ? 2 : 1);
  });
});
