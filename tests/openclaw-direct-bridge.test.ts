// 直连路径测试使用模拟服务及发送器，不写日历、不发送微信。
import { describe, expect, it, vi } from "vitest";
import { createDirectWeixinBridge } from "../src/openclaw/direct-bridge.js";

const options = { url: "http://127.0.0.1:37891/calendar-agent/shadow", secret: "test-secret" };
const response = () => new Response(JSON.stringify({ ok: true, reply: "已新增日程", actionType: "create_event" }));
const message = () => ({ accountId: "bot", senderId: "owner", messageId: 42, text: "明天上午9点开会", send: vi.fn().mockResolvedValue(undefined) });

describe("微信直连", () => {
  it("只执行一次并透传原文、真实消息标识和图片", async () => {
    const fetch = vi.fn().mockResolvedValue(response());
    const bridge = createDirectWeixinBridge({ ...options, fetch });
    const input = { ...message(), mediaPath: "/tmp/image.png", mediaType: "image/png" };
    await Promise.all([bridge(input), bridge(input)]);
    await bridge(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body).toMatchObject({ text: input.text, secret: options.secret, media: { path: input.mediaPath, type: input.mediaType } });
    expect(body.messageId).toMatch(/^weixin:[a-f0-9]{64}$/);
  });

  it("发送失败后复用回执而不重跑日历", async () => {
    const fetch = vi.fn().mockResolvedValue(response());
    const bridge = createDirectWeixinBridge({ ...options, fetch });
    const input = message();
    input.send.mockRejectedValueOnce(new Error("secret in upstream error"));
    await expect(bridge(input)).rejects.toThrow("微信回执发送失败");
    await bridge(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledTimes(2);
  });

  it("读取正文超时后提示结果待确认且同消息不再写入", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: () => new Promise(() => {}) });
    const bridge = createDirectWeixinBridge({ ...options, fetch, timeoutMs: 10 });
    const input = message();
    await bridge(input);
    await bridge(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledWith(expect.stringContaining("结果暂时无法确认"));
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("业务错误回执直接返回，绝不让模型循环重试", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, reply: "请补充日期" })));
    const bridge = createDirectWeixinBridge({ ...options, fetch });
    const input = message();
    await bridge(input);
    expect(input.send).toHaveBeenCalledWith("请补充日期");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("满载时不驱逐处理中请求，过期记录可释放", async () => {
    let finish!: (r: Response) => void;
    let now = 0;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; })).mockImplementation(async () => response());
    const bridge = createDirectWeixinBridge({ ...options, fetch, maxEntries: 1, ttlMs: 100, now: () => now });
    const first = message();
    const pending = bridge(first);
    await Promise.resolve();
    const second = { ...message(), messageId: 43 };
    await bridge(second);
    expect(second.send).toHaveBeenCalledWith(expect.stringContaining("请求较多"));
    finish(response());
    await pending;
    now = 101;
    await bridge(first);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("拒绝非本机地址、空密钥和缺失消息标识", async () => {
    expect(() => createDirectWeixinBridge({ ...options, url: "https://example.com" })).toThrow();
    expect(() => createDirectWeixinBridge({ ...options, secret: "" })).toThrow();
    const fetch = vi.fn();
    await expect(createDirectWeixinBridge({ ...options, fetch })({ ...message(), messageId: "" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
