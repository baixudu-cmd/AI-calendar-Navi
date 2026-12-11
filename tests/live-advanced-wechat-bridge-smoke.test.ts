import { describe, expect, it } from "vitest";
import {
  formatAdvancedWechatBridgeSmokeReport,
  parseAdvancedWechatBridgeActionType,
  runAdvancedWechatBridgeSmoke,
} from "../src/live/advanced-wechat-bridge-smoke.js";

describe("advanced WeChat bridge smoke", () => {
  it("runs the advanced bridge scenario through an injected dispatcher", async () => {
    const seen: Array<{ text: string; messageId: string; requestId: string }> = [];
    const actions = ["clarify", "create_event", "request_delete_event", "confirm_delete"];

    const result = await runAdvancedWechatBridgeSmoke({
      dispatch: async (input) => {
        seen.push({ text: input.text, messageId: input.messageId, requestId: input.requestId });
        const actionType = actions[seen.length - 1];
        return [
          "OpenClaw shadow caller smoke: passed",
          `requestId=${input.requestId}`,
          `actionType=${actionType}`,
          "已处理。",
        ].join("\n");
      },
    });

    expect(result.ok).toBe(true);
    expect(result.summary).toEqual({ total: 4, passed: 4, failed: 0 });
    expect(result.steps.map((step) => step.actionType)).toEqual(actions);
    expect(seen.map((item) => item.text)).toEqual(["明天约张总开会", "上午10点", "删掉刚才那个", "确认删除"]);
    expect(new Set(seen.map((item) => item.messageId)).size).toBe(4);
    expect(new Set(seen.map((item) => item.requestId)).size).toBe(4);
  });

  it("fails closed when bridge output does not contain the expected action", async () => {
    const result = await runAdvancedWechatBridgeSmoke({
      dispatch: async () => "OpenClaw shadow caller smoke: passed\nrequestId=req_1\nactionType=list_events\n已处理。",
    });

    expect(result.ok).toBe(false);
    expect(result.summary).toEqual({ total: 1, passed: 0, failed: 1 });
    expect(result.steps).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ family: "bridge_output" });
  });

  it.each([0, 1, 2])("stops after step %s fails without sending later commands", async (failedIndex) => {
    const sent: string[] = [];
    const result = await runAdvancedWechatBridgeSmoke({
      dispatch: async (input) => {
        sent.push(input.text);
        if (sent.length === failedIndex + 1) throw new Error("dispatch failed");
        return `actionType=${input.expectedAction}`;
      },
    });

    expect(sent).toHaveLength(failedIndex + 1);
    expect(sent).not.toContain("确认删除");
    expect(result.summary).toEqual({ total: failedIndex + 1, passed: failedIndex, failed: 1 });
  });

  it("stops before delete when creation returns the wrong action", async () => {
    const sent: string[] = [];
    const result = await runAdvancedWechatBridgeSmoke({
      dispatch: async (input) => {
        sent.push(input.text);
        return `actionType=${sent.length === 2 ? "clarify" : input.expectedAction}`;
      },
    });

    expect(sent).toEqual(["明天约张总开会", "上午10点"]);
    expect(result.summary).toEqual({ total: 2, passed: 1, failed: 1 });
  });

  it("parses actionType from diagnostic output only", () => {
    expect(parseAdvancedWechatBridgeActionType("OpenClaw shadow caller smoke: passed\nactionType=create_event\n已创建。")).toBe(
      "create_event",
    );
    expect(parseAdvancedWechatBridgeActionType("已创建。")).toBe("unknown");
  });

  it("prints a short report without leaking secrets", async () => {
    const result = await runAdvancedWechatBridgeSmoke({
      dispatch: async (input) => `OpenClaw shadow caller smoke: passed\nrequestId=${input.requestId}\nactionType=${input.expectedAction}\nsecret-value`,
    });

    const report = formatAdvancedWechatBridgeSmokeReport(result);

    expect(report).toContain("Advanced WeChat bridge smoke: passed");
    expect(report).toContain("Passed: 4");
    expect(report).not.toContain("secret-value");
  });
});
