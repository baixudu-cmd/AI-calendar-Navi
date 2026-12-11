// 主动发送的有界命令运行器：由 proactive-delivery 调用，不使用 shell，也不对外回传异常原文。

import { spawn } from "node:child_process";

export type OpenClawCommandFailure = "timeout" | "output-limit" | "spawn-error" | "invalid-config";
export type OpenClawCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  failure?: OpenClawCommandFailure;
};
export type OpenClawCommandOptions = {
  timeoutMs?: number;
  maxOutputBytes?: number;
  killGraceMs?: number;
};
export type OpenClawCommandRunner = (
  command: string,
  args: string[],
  options?: OpenClawCommandOptions,
) => Promise<OpenClawCommandResult>;

const DEFAULT_LIMITS = { timeoutMs: 30_000, maxOutputBytes: 256 * 1024, killGraceMs: 100 };

// 校验边界参数，防止无效计时值或无限输出取消保护。
function resolveLimits(options: OpenClawCommandOptions): typeof DEFAULT_LIMITS | undefined {
  const limits = {
    timeoutMs: options.timeoutMs ?? DEFAULT_LIMITS.timeoutMs,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_LIMITS.maxOutputBytes,
    killGraceMs: options.killGraceMs ?? DEFAULT_LIMITS.killGraceMs,
  };
  return Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647)
    ? limits
    : undefined;
}

// 限制整个子进程生命周期及 stdout/stderr 合计字节；终止失败也不会开启其他发送通道。
export async function runOpenClawCommand(
  command: string,
  args: string[],
  options: OpenClawCommandOptions = {},
): Promise<OpenClawCommandResult> {
  const resolved = resolveLimits(options);
  if (!resolved) return { status: null, stdout: "", stderr: "", failure: "invalid-config" };
  const limits = resolved;
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve({ status: null, stdout: "", stderr: "", failure: "spawn-error" });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let failure: OpenClawCommandFailure | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => stop("timeout"), limits.timeoutMs);

    // 只结算一次并清理计时器；异常结束时丢弃可能包含凭据的命令输出。
    function finish(status: number | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(failure
        ? { status: null, stdout: "", stderr: "", failure }
        : { status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    }

    // 先请求退出；忽略退出请求的进程在短暂宽限后被强制终止。
    function stop(reason: OpenClawCommandFailure): void {
      if (settled || failure) return;
      failure = reason;
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        child.unref();
        finish(null);
      }, limits.killGraceMs);
      child.kill("SIGTERM");
    }

    // 按字节统计两个输出流，不保存超过上限的块。
    function collect(chunks: Buffer[], chunk: Buffer): void {
      if (settled || failure) return;
      outputBytes += chunk.length;
      if (outputBytes > limits.maxOutputBytes) {
        stop("output-limit");
        return;
      }
      chunks.push(chunk);
    }

    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.on("error", () => {
      if (settled || failure) return;
      failure = "spawn-error";
      stopAfterError();
    });
    child.once("close", (status) => finish(status));

    // 启动或运行异常只返回固定失败分类，不拼接系统错误或命令参数。
    function stopAfterError(): void {
      finish(null);
      child.kill("SIGKILL");
      child.unref();
    }
  });
}
