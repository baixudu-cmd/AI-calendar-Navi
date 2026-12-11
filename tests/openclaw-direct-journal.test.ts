// 持久化直连测试使用临时文件和模拟接口，与真实日历、微信隔离。
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDirectWeixinBridge } from "../src/openclaw/direct-bridge.js";

const base = { url: "http://127.0.0.1:37891/calendar-agent/shadow", secret: "test-secret" };
let journalPath: string;

// 构造稳定消息标识，发送器只记录调用。
function message(messageId = 42) {
  return { accountId: "bot", senderId: "owner", messageId, text: "明天上午9点开会", send: vi.fn().mockResolvedValue(undefined) };
}

// 与入口使用相同哈希，便于模拟进程中断留下的文件。
function key(messageId = 42) {
  return createHash("sha256").update(JSON.stringify(["bot", "owner", String(messageId)])).digest("hex");
}

// 模拟业务服务的明确响应。
function response(reply = "已新增日程", ok = true) {
  return new Response(JSON.stringify({ ok, reply }));
}

// 读取真实落盘内容，检查状态和并发更新结果。
async function entries() {
  return JSON.parse(await fs.readFile(journalPath, "utf8")).entries;
}

// 写入重启前已有的记录，不经由当前桥接实例。
async function seed(records: Record<string, unknown>) {
  await fs.writeFile(journalPath, JSON.stringify({ version: 1, entries: records }), "utf8");
}

beforeEach(async () => {
  journalPath = join(await fs.mkdtemp(join(tmpdir(), "navi-direct-journal-")), "messages.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("微信直连持久化", () => {
  it("首次文件不存在正常创建，业务和发送前分别完成落盘", async () => {
    const fetch = vi.fn(async () => {
      expect((await entries())[key()]).toEqual({ createdAt: 100, status: "processing" });
      return response();
    });
    const input = message();
    input.send.mockImplementation(async () => {
      expect((await entries())[key()]).toEqual({ createdAt: 100, status: "reply_ready", reply: "已新增日程" });
    });
    await createDirectWeixinBridge({ ...base, journalPath, fetch, now: () => 100 })(input);
    expect((await entries())[key()].status).toBe("sent");
    expect((await fs.stat(journalPath)).mode & 0o777).toBe(0o600);
  });

  it("发送成功后重启忽略同一消息", async () => {
    const fetch = vi.fn(async () => response());
    const input = message();
    await createDirectWeixinBridge({ ...base, journalPath, fetch })(input);
    await createDirectWeixinBridge({ ...base, journalPath, fetch })(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledTimes(1);
  });

  it("恢复 sent 后沿用原发送时间计算 TTL", async () => {
    await seed({ [key()]: { createdAt: 0, status: "sent", sentAt: 0 } });
    let now = 50;
    const fetch = vi.fn(async () => response());
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch, ttlMs: 100, now: () => now });
    const input = message();
    await bridge(input);
    expect(fetch).not.toHaveBeenCalled();
    expect(input.send).not.toHaveBeenCalled();
    now = 101;
    await bridge(input);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("重启遇到 processing 只回复待核对，过期也不重跑业务", async () => {
    await seed({ [key()]: { status: "processing", createdAt: 0 } });
    const fetch = vi.fn();
    const input = message();
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch, ttlMs: 100, now: () => 1000 });
    await bridge(input);
    await bridge(input);
    expect(fetch).not.toHaveBeenCalled();
    expect(input.send).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledWith(expect.stringContaining("结果暂时无法确认"));
    expect((await entries())[key()].status).toBe("sent");
  });

  it("发送失败后重启只发送原回执", async () => {
    const fetch = vi.fn(async () => response());
    const input = message();
    input.send.mockRejectedValueOnce(new Error("upstream secret"));
    await expect(createDirectWeixinBridge({ ...base, journalPath, fetch })(input)).rejects.toThrow("微信回执发送失败");
    expect((await entries())[key()].status).toBe("reply_ready");
    await createDirectWeixinBridge({ ...base, journalPath, fetch })(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenNthCalledWith(2, "已新增日程");
  });

  it("同进程发送失败也只重发回复", async () => {
    const fetch = vi.fn(async () => response());
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch });
    const input = message();
    input.send.mockRejectedValueOnce(new Error("send failed"));
    await expect(bridge(input)).rejects.toThrow("微信回执发送失败");
    await bridge(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledTimes(2);
  });

  it("恢复未发送的业务错误回复也不重跑业务", async () => {
    await seed({ [key()]: { status: "reply_ready", createdAt: 0, reply: "请补充日期" } });
    const fetch = vi.fn();
    const input = message();
    await createDirectWeixinBridge({ ...base, journalPath, fetch })(input);
    expect(fetch).not.toHaveBeenCalled();
    expect(input.send).toHaveBeenCalledWith("请补充日期");
  });

  it("主账号只对明确尚未发送的回执限次重试，并且不会重跑业务", async () => {
    const fetch = vi.fn(async () => response());
    const sendRetryWait = vi.fn().mockResolvedValue(undefined);
    const input = { ...message(), deliveryContextToken: "private-test-context" };
    input.send.mockImplementationOnce(async () => {
      expect((await entries())[key()]).toEqual(expect.objectContaining({ status: "sending" }));
      throw Object.assign(new Error("本地发送钩子失败"), { code: "WECHAT_REPLY_CONFIRMED_UNSENT" });
    });
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch, sendRetryWait });
    await bridge(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sendRetryWait.mock.calls).toEqual([[250]]);
    expect(input.send).toHaveBeenCalledTimes(2);
    expect((await entries())[key()]).toEqual(expect.objectContaining({ status: "sent" }));
    expect(JSON.stringify(await entries())).not.toContain(input.deliveryContextToken);
  });

  it("主账号重启会补发明确未送达的回执，保留原接收人与上下文", async () => {
    const fetch = vi.fn(async () => response());
    const sendRetryWait = vi.fn().mockResolvedValue(undefined);
    const input = { ...message(), deliveryContextToken: "context-for-original-message" };
    input.send.mockRejectedValue(Object.assign(Error("还没开始发送"), { code: "WECHAT_REPLY_CONFIRMED_UNSENT" }));
    await expect(createDirectWeixinBridge({ ...base, journalPath, fetch, sendRetryWait })(input)).rejects.toThrow("微信回执发送失败");
    expect(input.send).toHaveBeenCalledTimes(3);
    expect(sendRetryWait.mock.calls).toEqual([[250], [1000]]);
    expect((await entries())[key()]).toEqual(expect.objectContaining({ status: "reply_ready" }));
    expect((await fs.stat(journalPath)).mode & 0o777).toBe(0o600);
    const restarted = createDirectWeixinBridge({ ...base, journalPath, fetch, sendRetryWait });
    const send = vi.fn().mockResolvedValue(undefined);
    await restarted.recover("another-bot", send);
    expect(send).not.toHaveBeenCalled();
    await restarted.recover("bot", send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("已新增日程",
      { accountId: "bot", senderId: "owner", messageId: "42", contextToken: input.deliveryContextToken });
    await restarted.recover("bot", send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("主账号的发送结果不明时，重投和重启检查都不会重复发送", async () => {
    const fetch = vi.fn(async () => response());
    const sendRetryWait = vi.fn().mockResolvedValue(undefined);
    const input = { ...message(), deliveryContextToken: "original-context" };
    input.send.mockRejectedValueOnce(Error("平台响应中断"));
    const started = createDirectWeixinBridge({ ...base, journalPath, fetch, sendRetryWait });
    await expect(started(input)).rejects.toThrow("微信回执发送失败");
    expect((await entries())[key()]).toEqual(expect.objectContaining({ status: "sending" }));
    expect(JSON.stringify(await entries())).not.toContain(input.deliveryContextToken);
    await started(input);
    const restarted = createDirectWeixinBridge({ ...base, journalPath, fetch, sendRetryWait });
    await restarted.recover("bot", input.send);
    await restarted(input);
    expect(input.send).toHaveBeenCalledTimes(1);
    expect(sendRetryWait).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("首次并发加载和异步更新不丢记录，同消息共享任务", async () => {
    const read = vi.spyOn(fs, "readFile");
    const fetch = vi.fn(async () => response());
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch });
    const inputs = Array.from({ length: 20 }, (_, i) => message(i));
    await Promise.all(inputs.flatMap(input => [bridge(input), bridge(input)]));
    expect(read).toHaveBeenCalledTimes(1);
    const saved = await entries();
    expect(Object.keys(saved)).toHaveLength(20);
    expect(Object.values(saved).every((entry: any) => entry.status === "sent")).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(20);
    expect(inputs.every(input => input.send.mock.calls.length === 1)).toBe(true);
  });

  it("读取已有记录的并发加载不会执行已有业务", async () => {
    await seed({ [key()]: { status: "reply_ready", createdAt: Date.now(), reply: "原来的回复" } });
    const fetch = vi.fn(async () => response());
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch });
    const old = message();
    await Promise.all([bridge(old), bridge(message(43)), bridge(old)]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(old.send).toHaveBeenCalledWith("原来的回复");
    expect(Object.keys(await entries())).toHaveLength(2);
  });

  it("processing 写入失败时不执行业务，并停止后续新业务", async () => {
    vi.spyOn(fs, "rename").mockRejectedValue(new Error("text/token in disk error"));
    const log = vi.fn();
    const fetch = vi.fn(async () => response());
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch, log });
    const input = message();
    await expect(bridge(input)).rejects.toThrow("消息记录");
    await expect(bridge(message(43))).rejects.toThrow("消息记录");
    expect(fetch).not.toHaveBeenCalled();
    expect(input.send).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/text\/token|test-secret|明天/);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ outcome: "journal_failed" }));
  });

  it("临时文件创建失败时拒绝执行业务", async () => {
    vi.spyOn(fs, "open").mockRejectedValueOnce(new Error("permission denied"));
    const fetch = vi.fn(async () => response());
    const input = message();
    await expect(createDirectWeixinBridge({ ...base, journalPath, fetch })(input)).rejects.toThrow("消息记录");
    expect(fetch).not.toHaveBeenCalled();
    expect(input.send).not.toHaveBeenCalled();
  });

  it("刷新临时文件失败时不替换原文件、不执行业务", async () => {
    await seed({ [key()]: { createdAt: 0, status: "processing" } });
    const original = await fs.readFile(journalPath, "utf8");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (path, flags, mode) => {
      const file = await open(path, flags, mode);
      vi.spyOn(file, "sync").mockRejectedValueOnce(new Error("disk full"));
      return file;
    });
    const rename = vi.spyOn(fs, "rename");
    const fetch = vi.fn(async () => response());
    await expect(createDirectWeixinBridge({ ...base, journalPath, fetch })(message(43))).rejects.toThrow("消息记录");
    expect(rename).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await fs.readFile(journalPath, "utf8")).toBe(original);
  });

  it("reply_ready 写入失败不发成功回复，重启只告知待核对", async () => {
    const rename = fs.rename.bind(fs);
    const move = vi.spyOn(fs, "rename").mockImplementationOnce(rename).mockRejectedValue(new Error("disk failed"));
    const fetch = vi.fn(async () => response());
    const input = message();
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch });
    await expect(bridge(input)).rejects.toThrow("消息记录");
    expect(input.send).not.toHaveBeenCalled();
    expect((await entries())[key()].status).toBe("processing");
    await expect(bridge(message(43))).rejects.toThrow("消息记录");
    move.mockRestore();
    await createDirectWeixinBridge({ ...base, journalPath, fetch })(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledWith(expect.stringContaining("结果暂时无法确认"));
  });

  it("sent 写入失败保留可重发回复，重启不重复执行业务", async () => {
    const rename = fs.rename.bind(fs);
    const move = vi.spyOn(fs, "rename").mockImplementationOnce(rename).mockImplementationOnce(rename).mockRejectedValue(new Error("disk failed"));
    const fetch = vi.fn(async () => response());
    const input = message();
    await expect(createDirectWeixinBridge({ ...base, journalPath, fetch })(input)).rejects.toThrow("消息记录");
    expect((await entries())[key()].status).toBe("reply_ready");
    move.mockRestore();
    await createDirectWeixinBridge({ ...base, journalPath, fetch })(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    "{bad json",
    JSON.stringify({ version: 2, entries: {} }),
    JSON.stringify({ version: 1, entries: { [key()]: { createdAt: 0, status: "unknown" } } }),
    JSON.stringify({ version: 1, entries: { [key()]: { createdAt: 0, status: "reply_ready" } } }),
    JSON.stringify({ version: 1, entries: { "not-a-hash": { createdAt: 0, status: "processing" } } }),
    JSON.stringify({ version: 1, entries: { [key()]: { createdAt: -1, status: "processing" } } }),
    JSON.stringify({ version: 1, entries: { [key()]: { createdAt: 0, status: "sent" } } }),
    JSON.stringify({ version: 1, entries: [] }),
  ])("损坏文件拒绝执行且保留原文件 %#", async content => {
    await fs.writeFile(journalPath, content, "utf8");
    const fetch = vi.fn();
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch });
    await expect(bridge(message())).rejects.toThrow("消息记录");
    await expect(bridge(message(43))).rejects.toThrow("消息记录");
    expect(fetch).not.toHaveBeenCalled();
    expect(await fs.readFile(journalPath, "utf8")).toBe(content);
  });

  it("读取失败与首次不存在区分处理，拒绝覆盖目录", async () => {
    const fetch = vi.fn();
    const directory = join(journalPath, "..");
    await expect(createDirectWeixinBridge({ ...base, journalPath: directory, fetch })(message())).rejects.toThrow("消息记录");
    expect(fetch).not.toHaveBeenCalled();
    expect((await fs.stat(directory)).isDirectory()).toBe(true);
  });

  it("超时后的未知结果持久化，重启后不自动重写", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: () => new Promise(() => {}) });
    const input = message();
    input.send.mockRejectedValueOnce(new Error("delivery failed"));
    await expect(createDirectWeixinBridge({ ...base, journalPath, fetch, timeoutMs: 10 })(input)).rejects.toThrow("微信回执发送失败");
    await createDirectWeixinBridge({ ...base, journalPath, fetch })(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenNthCalledWith(2, expect.stringContaining("结果暂时无法确认"));
  });

  it("满载不提前驱逐 processing，恢复旧消息仍然只核对结果", async () => {
    await seed({ [key()]: { status: "processing", createdAt: 0 } });
    const fetch = vi.fn(async () => response());
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch, maxEntries: 1, ttlMs: 100, now: () => 1000 });
    const next = message(43);
    await bridge(next);
    expect(next.send).toHaveBeenCalledWith(expect.stringContaining("请求较多"));
    expect(fetch).not.toHaveBeenCalled();
    expect((await entries())[key()].status).toBe("processing");
    await bridge(message());
    expect(fetch).not.toHaveBeenCalled();
  });

  it("实际请求处理中超过 TTL 也不被新消息驱逐", async () => {
    let finish!: (response: Response) => void;
    let begin!: () => void;
    const begun = new Promise<void>(resolve => { begin = resolve; });
    let now = 0;
    const fetch = vi.fn(() => {
      begin();
      return new Promise<Response>(resolve => { finish = resolve; });
    });
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch, maxEntries: 1, ttlMs: 100, now: () => now });
    const first = message();
    const pending = bridge(first);
    await begun;
    now = 1000;
    const next = message(43);
    await bridge(next);
    expect(next.send).toHaveBeenCalledWith(expect.stringContaining("请求较多"));
    expect((await entries())[key()].status).toBe("processing");
    finish(response());
    await pending;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await entries())[key()].status).toBe("sent");
  });

  it("已发送记录按 TTL 和容量释放，未送达回复不会被新消息挤掉", async () => {
    const fetch = vi.fn(async () => response());
    let now = 0;
    const bridge = createDirectWeixinBridge({ ...base, journalPath, fetch, maxEntries: 1, ttlMs: 100, now: () => now });
    await bridge(message());
    await bridge(message(43));
    expect(Object.keys(await entries())).toEqual([key(43)]);
    now = 101;
    await bridge(message(43));
    expect(fetch).toHaveBeenCalledTimes(3);
    const unsent = message(44);
    unsent.send.mockRejectedValue(new Error("send failed"));
    await expect(bridge(unsent)).rejects.toThrow("微信回执发送失败");
    now = 1000;
    const next = message(45);
    await bridge(next);
    expect(next.send).toHaveBeenCalledWith(expect.stringContaining("请求较多"));
    expect((await entries())[key(44)].status).toBe("reply_ready");
  });

  it("回执中的入口密钥不写入文件或日志", async () => {
    const fetch = vi.fn(async () => response(`失败详情 ${base.secret}`));
    const log = vi.fn();
    const input = message();
    input.send.mockRejectedValueOnce(new Error("send failed"));
    await expect(createDirectWeixinBridge({ ...base, journalPath, fetch, log })(input)).rejects.toThrow("微信回执发送失败");
    expect((await entries())[key()].reply).toBe("失败详情 [redacted]");
    expect(await fs.readFile(journalPath, "utf8")).not.toContain(base.secret);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/失败详情|test-secret|明天/);
  });

  it("生产入口从环境变量选择记录文件，仍只调用模拟接口", async () => {
    vi.resetModules();
    vi.stubEnv("NAVI_DIRECT_ENV_FILE", "");
    vi.stubEnv("NAVI_DIRECT_SHADOW_URL", base.url);
    vi.stubEnv("WECHAT_ENTRY_SECRET", base.secret);
    vi.stubEnv("NAVI_DIRECT_JOURNAL_FILE", journalPath);
    const fetch = vi.fn(async () => response());
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { handleDirectWeixinMessage } = await import("../src/openclaw/direct-bridge.js");
    await handleDirectWeixinMessage(message());
    expect((await entries())[key()].status).toBe("sent");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
