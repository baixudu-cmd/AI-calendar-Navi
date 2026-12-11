// 有界命令运行测试：所有子进程都用模拟对象，不启动真实 OpenClaw。

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runOpenClawCommand } from "../src/live/proactive-command.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

// 构造可控制退出和输出的子进程替身。
function createChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
}

describe("有界主动发送命令", () => {
  let child: ReturnType<typeof createChild>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(spawn).mockReset();
    child = createChild();
    vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("正常退出保留输出并清理计时器，不使用 shell", async () => {
    const pending = runOpenClawCommand("fake-openclaw", ["正文 with spaces"]);
    child.stdout.write(Buffer.from("成功"));
    child.stderr.write(Buffer.from("提示"));
    child.emit("close", 0);
    expect(await pending).toEqual({ status: 0, stdout: "成功", stderr: "提示" });
    expect(spawn).toHaveBeenCalledWith("fake-openclaw", ["正文 with spaces"], { stdio: ["ignore", "pipe", "pipe"] });
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时先请求退出，忽略请求后强制终止并有界返回", async () => {
    const pending = runOpenClawCommand("fake", [], { timeoutMs: 20, killGraceMs: 5 });
    await vi.advanceTimersByTimeAsync(20);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(5);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(await pending).toEqual({ status: null, stdout: "", stderr: "", failure: "timeout" });
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    expect(child.unref).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时后退出即使返回零也不能变为成功，且不再强制终止", async () => {
    const pending = runOpenClawCommand("fake", [], { timeoutMs: 20, killGraceMs: 5 });
    child.stdout.write("secret-token");
    await vi.advanceTimersByTimeAsync(20);
    child.emit("close", 0);
    expect(await pending).toEqual({ status: null, stdout: "", stderr: "", failure: "timeout" });
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["stdout", "stderr"] as const)("%s 单个超大输出块触发限制", async (stream) => {
    const pending = runOpenClawCommand("fake", [], { maxOutputBytes: 8, killGraceMs: 5 });
    child[stream].write(Buffer.alloc(100, 97));
    await vi.advanceTimersByTimeAsync(5);
    expect(await pending).toEqual({ status: null, stdout: "", stderr: "", failure: "output-limit" });
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("合计两个输出流并按 UTF-8 字节计数", async () => {
    const pending = runOpenClawCommand("fake", [], { maxOutputBytes: 8, killGraceMs: 5 });
    child.stdout.write("中文");
    child.stderr.write("abc");
    await vi.advanceTimersByTimeAsync(5);
    expect(await pending).toMatchObject({ failure: "output-limit", stdout: "", stderr: "" });
  });

  it("恰好达到上限仍能正常结束", async () => {
    const pending = runOpenClawCommand("fake", [], { maxOutputBytes: 8 });
    child.stdout.write("1234");
    child.stderr.write("5678");
    child.emit("close", 0);
    expect(await pending).toEqual({ status: 0, stdout: "1234", stderr: "5678" });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("异步启动错误不暴露原始错误或已缓存输出", async () => {
    const pending = runOpenClawCommand("secret-path", ["secret-message"]);
    child.stdout.write("secret-account");
    child.emit("error", new Error("secret-token"));
    child.emit("close", 1);
    expect(await pending).toEqual({ status: null, stdout: "", stderr: "", failure: "spawn-error" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("同步启动错误返回固定分类", async () => {
    vi.mocked(spawn).mockImplementation(() => { throw new Error("secret-token"); });
    expect(await runOpenClawCommand("fake", [])).toEqual({ status: null, stdout: "", stderr: "", failure: "spawn-error" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("终止过程发出错误时仍尝试强制退出，晚到错误不再次结算", async () => {
    child.kill.mockImplementation(() => {
      child.emit("error", new Error("private-token"));
      return false;
    });
    const pending = runOpenClawCommand("fake", [], { timeoutMs: 20, killGraceMs: 5 });
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toEqual({ status: null, stdout: "", stderr: "", failure: "timeout" });
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    child.emit("error", new Error("late-private-token"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("信号退出保留空状态供发送层拒绝重发", async () => {
    const pending = runOpenClawCommand("fake", []);
    child.emit("close", null, "SIGTERM");
    expect(await pending).toEqual({ status: null, stdout: "", stderr: "" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { timeoutMs: 0 }, { timeoutMs: NaN }, { timeoutMs: 2_147_483_648 },
    { maxOutputBytes: Infinity }, { maxOutputBytes: -1 }, { killGraceMs: 0 },
  ])("无效配置不启动进程：%j", async (options) => {
    expect(await runOpenClawCommand("fake", [], options)).toMatchObject({ failure: "invalid-config" });
    expect(spawn).not.toHaveBeenCalled();
  });
});
