// 结构化重复展开回归：只比较内存日期，不访问外部日历、模型或真实状态。
import { describe, it, expect } from "vitest";
import { expandRecurringDraft } from "../src/calendar/recurrence-expansion.js";
import type { EventDraft, RecurrenceRuleDraft } from "../src/contract/index.js";

// 构造固定本地日历草稿，测试不依赖机器时区或当前日期。
function event(date: string, recurrence: RecurrenceRuleDraft, extra: Partial<EventDraft> = {}): EventDraft & { recurrence: RecurrenceRuleDraft } {
  return { title: "内存重复事项", date, startTime: "09:00", endTime: "10:00", ...extra, recurrence };
}

// 提取实例开始日以检查序列和次数，不把内部计算写进期望值。
function dates(draft: EventDraft & { recurrence: RecurrenceRuleDraft }, startDate: string, endDate: string) {
  return expandRecurringDraft(draft, { startDate, endDate }).map(item => item.date);
}

describe("重复日期序列", () => {
  it("每天从真实开始日展开，窗口首尾日期都包含", () => {
    expect(dates(event("2026-12-30", { frequency: "daily" }), "2026-12-29", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  });
  it("隔两天从序列中途查询时不重新锚定", () => {
    expect(dates(event("2026-01-01", { frequency: "daily", interval: 2 }), "2026-01-04", "2026-01-10")).toEqual(["2026-01-05", "2026-01-07", "2026-01-09"]);
  });
  it("每周一和周三排序且去重，首周不取起始日前的周一", () => {
    expect(dates(event("2026-12-30", { frequency: "weekly", byWeekday: ["WE", "MO", "WE"] }), "2026-12-28", "2027-01-06")).toEqual(["2026-12-30", "2027-01-04", "2027-01-06"]);
  });
  it("双周按原起始周周一锚定，跨年窗口不重置周期", () => {
    expect(dates(event("2026-12-30", { frequency: "weekly", interval: 2, byWeekday: ["MO", "WE"] }), "2027-01-01", "2027-01-20")).toEqual(["2027-01-11", "2027-01-13"]);
  });
  it("周日属于原周末，双周周日和周一不会被窗口当成同一周", () => {
    expect(dates(event("2026-12-27", { frequency: "weekly", interval: 2, byWeekday: ["MO", "SU"] }), "2026-12-27", "2027-01-11")).toEqual(["2026-12-27", "2027-01-04", "2027-01-10"]);
  });
  it("daily count累计窗口外的次数，窗口不能重新获得次数额度", () => {
    expect(dates(event("2026-01-01", { frequency: "daily", interval: 2, count: 3 }), "2026-01-04", "2026-01-15")).toEqual(["2026-01-05"]);
    expect(dates(event("2026-01-01", { frequency: "daily", count: 3 }), "2026-02-01", "2026-02-10")).toEqual([]);
  });
  it("weekly count正确处理起始日处于周中，以及窗口前已消耗的次数", () => {
    expect(dates(event("2026-12-30", { frequency: "weekly", interval: 2, byWeekday: ["MO", "WE"], count: 3 }), "2027-01-01", "2027-02-01")).toEqual(["2027-01-11", "2027-01-13"]);
  });
  it("闰年跨月每天序列保留2月29日", () => {
    expect(dates(event("2028-02-28", { frequency: "daily", count: 3 }), "2028-02-28", "2028-03-01")).toEqual(["2028-02-28", "2028-02-29", "2028-03-01"]);
  });
});

describe("跨日重叠和实例内容", () => {
  it("包含窗口前一天开始、仍占用窗口的实例，并平移结束日期", () => {
    const results = expandRecurringDraft(event("2026-12-30", { frequency: "daily", count: 3 }, { startTime: "23:30", endDate: "2026-12-31", endTime: "01:00" }), { startDate: "2026-12-31", endDate: "2026-12-31" });
    expect(results.map(item => [item.date, item.endDate, item.endTime])).toEqual([["2026-12-30", "2026-12-31", "01:00"], ["2026-12-31", "2027-01-01", "01:00"]]);
  });
  it("结束恰好落在窗口零点的旧实例不算重叠", () => {
    expect(dates(event("2026-12-30", { frequency: "daily", count: 1 }, { startTime: "23:00", endDate: "2026-12-31", endTime: "00:00" }), "2026-12-31", "2026-12-31")).toEqual([]);
  });
  it("缺结束时间时沿用项目默认60分钟，跨午夜不会漏掉前日实例", () => {
    const results = expandRecurringDraft(event("2026-12-30", { frequency: "daily", count: 1 }, { startTime: "23:30", endTime: undefined }), { startDate: "2026-12-31", endDate: "2026-12-31" });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ date: "2026-12-30", endDate: "2026-12-31", endTime: "00:30" });
  });
  it("多日周重复可以与较远窗口重叠，count仍按开始次数限制", () => {
    const results = expandRecurringDraft(event("2026-12-28", { frequency: "weekly", byWeekday: ["MO"], count: 1 }, { endDate: "2027-01-02" }), { startDate: "2027-01-01", endDate: "2027-01-03" });
    expect(results.map(item => item.date)).toEqual(["2026-12-28"]);
  });
  it("返回单次实例去掉recurrence，元数据保留且实例不共享数组", () => {
    const draft = event("2026-10-30", { frequency: "daily", count: 2 }, { sourceIds: ["seed_fixture"], reminderMinutes: [45, 10], notes: "备注", location: "地点" });
    const results = expandRecurringDraft(draft, { startDate: "2026-10-30", endDate: "2026-10-31" });
    expect(results[0].recurrence).toBeUndefined();
    expect(results[0]).toMatchObject({ sourceIds: ["seed_fixture"], reminderMinutes: [45, 10], notes: "备注", location: "地点" });
    results[0].sourceIds!.push("modified");
    expect(draft.sourceIds).toEqual(["seed_fixture"]);
    expect(results[1].sourceIds).toEqual(["seed_fixture"]);
  });
});

describe("输入和计算边界", () => {
  it("超过容量整次报错，不能静默截断为前几项", () => {
    const draft = event("2026-01-01", { frequency: "daily" });
    expect(() => expandRecurringDraft(draft, { startDate: "2026-01-01", endDate: "2026-01-03" }, { maxOccurrences: 2 })).toThrow(/上限|超限/);
    expect(expandRecurringDraft(draft, { startDate: "2026-01-01", endDate: "2026-01-02" }, { maxOccurrences: 2 })).toHaveLength(2);
    expect(() => expandRecurringDraft(draft, { startDate: "2026-01-01", endDate: "2030-01-01" })).toThrow(/上限|超限/);
  });
  it("首日不属于BYDAY时明确报错，不生成与服务器可能不同的序列", () => {
    expect(() => dates(event("2026-12-29", { frequency: "weekly", byWeekday: ["MO", "WE"] }), "2026-12-29", "2027-01-10")).toThrow(/起始|星期/);
  });
  it.each([0, -1, 1.5, NaN, Infinity])("非法interval=%s会报错", interval => {
    expect(() => dates(event("2026-10-30", { frequency: "daily", interval }), "2026-10-30", "2026-11-01")).toThrow();
  });
  it.each([0, -1, 1.5, NaN, Infinity])("非法count=%s会报错", count => {
    expect(() => dates(event("2026-10-30", { frequency: "daily", count }), "2026-10-30", "2026-11-01")).toThrow();
  });
  it("非法日期、倒置窗口及缺少跨日结束信息都会明确报错", () => {
    expect(() => dates(event("2026-02-30", { frequency: "daily" }), "2026-03-01", "2026-03-02")).toThrow();
    expect(() => dates(event("2026-10-30", { frequency: "daily" }), "2026-11-01", "2026-10-30")).toThrow();
    expect(() => dates(event("2026-10-30", { frequency: "daily" }, { startTime: "23:30", endTime: "01:00" }), "2026-10-30", "2026-11-01")).toThrow();
    expect(() => dates(event("2026-10-30", { frequency: "daily" }, { endDate: "2026-10-31", endTime: undefined }), "2026-10-30", "2026-11-01")).toThrow();
  });
  it("非法星期、空BYDAY和自由RRULE都拒绝", () => {
    for (const recurrence of [{ frequency: "weekly", byWeekday: [] }, { frequency: "weekly", byWeekday: ["XX"] }, { frequency: "daily", rrule: "FREQ=DAILY" }, { frequency: "monthly" }]) {
      expect(() => dates(event("2026-10-30", recurrence as RecurrenceRuleDraft), "2026-10-30", "2026-11-01")).toThrow();
    }
  });
  it("过去数千年的序列按数学位置跳过，不逐日扫到查询窗口", () => {
    expect(dates(event("0001-01-01", { frequency: "daily", count: 4_000_000 }), "9999-12-29", "9999-12-31")).toEqual(["9999-12-29", "9999-12-30", "9999-12-31"]);
    expect(dates(event("0001-01-01", { frequency: "weekly", interval: 2, byWeekday: ["MO"] }), "9999-12-20", "9999-12-31")).toEqual(["9999-12-27"]);
  });
});

// 调用配置和日期边界也要明确失败，不用隐含截断掩盖缺失实例。
describe("调用边界", () => {
  it.each([0, -1, 1.5, Infinity])("容量配置%s无效时拒绝", maxOccurrences => {
    expect(() => expandRecurringDraft(event("2026-10-30", { frequency: "daily" }), { startDate: "2026-10-30", endDate: "2026-10-31" }, { maxOccurrences })).toThrow(/maxOccurrences/);
  });
  it("跨日结束超出四位年范围时报错，不静默省掉尾部", () => {
    expect(() => expandRecurringDraft(event("9999-12-31", { frequency: "daily", count: 1 }, { startTime: "23:30", endTime: undefined }), { startDate: "9999-12-31", endDate: "9999-12-31" })).toThrow(/日期范围/);
  });
});
