// P6 主动消息发送闸门：只发送已经生成好的文本，不判断日程语义。

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runOpenClawCommand, type OpenClawCommandOptions, type OpenClawCommandRunner } from "./proactive-command.js";

export type { OpenClawCommandResult, OpenClawCommandRunner, OpenClawCommandOptions } from "./proactive-command.js";

export type ProactiveDeliveryMode = string;

export type ProactiveDeliveryInput = {
  key: string;
  message: string;
  mode: string;
  clientId?: string;
};

export type ProactiveDeliveryResult =
  | {
      ok: true;
      mode: ProactiveDeliveryMode;
      message: string;
    }
  | {
      ok: false;
      mode: ProactiveDeliveryMode;
      message: string;
      // 请求可能已经送达时，调用方不得自动重发。
      deliveryUncertain?: boolean;
    };

export type ProactiveDelivery = {
  deliver(input: ProactiveDeliveryInput): Promise<ProactiveDeliveryResult>;
};

type FetchLikeResponse = {
  ok: boolean;
  status: number;
  text(): Promise<string>;
};

export type OpenClawWeixinDirectFetch = (url: string, init: {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<FetchLikeResponse>;

export type OpenClawWeixinDeliveryInput = {
  openclawPath?: string;
  openclawHome?: string;
  transport?: "direct" | "cli";
  pluginVersion?: string;
  accountId: string;
  target: string;
  run?: OpenClawCommandRunner;
  runner?: OpenClawCommandRunner;
  directFetch?: OpenClawWeixinDirectFetch;
  commandOptions?: OpenClawCommandOptions;
  directTimeoutMs?: number;
};

// 创建 dry-run 发送器，默认只确认文本已走到发送闸门。
export function createDryRunProactiveDelivery(): ProactiveDelivery {
  return {
    async deliver() {
      return { ok: true, mode: "dry-run", message: "dry-run delivery completed" };
    },
  };
}

// 创建注入式发送器，供测试和本地 smoke 使用。
export function createInjectedProactiveDelivery(deliver: (input: ProactiveDeliveryInput) => Promise<ProactiveDeliveryResult>): ProactiveDelivery {
  return { deliver };
}

// 创建函数式发送器，供计划测试和本地 smoke 使用。
export function createFunctionProactiveDelivery(
  mode: ProactiveDeliveryMode,
  send: (input: ProactiveDeliveryInput) => Promise<ProactiveDeliveryResult>,
): ProactiveDelivery {
  return {
    async deliver(input) {
      const result = await send(input);
      return { ...result, mode: result.mode || mode };
    },
  };
}

// 默认通过 CLI 发送；显式 direct 复用账号文件直发，失败时不切换通道或重发。
export function createOpenClawWeixinProactiveDelivery(input: OpenClawWeixinDeliveryInput): ProactiveDelivery {
  const runner = input.run || input.runner || runOpenClawCommand;
  const openclawPath = input.openclawPath || "openclaw";

  // 显式直发和旧 CLI 未知通道回退共用发送逻辑，只返回本次结果。
  async function deliverDirect(message: ProactiveDeliveryInput): Promise<ProactiveDeliveryResult> {
    const result = await sendDirectWeixinMessage({
      openclawPath,
      openclawHome: input.openclawHome,
      accountId: input.accountId,
      target: input.target,
      message: message.message,
      clientId: message.clientId,
      directFetch: input.directFetch,
      directTimeoutMs: input.directTimeoutMs,
      pluginVersion: input.pluginVersion,
    });
    return result.ok
      ? { ok: true, mode: "wechat", message: "openclaw weixin direct delivery completed" }
      : { ok: false, mode: "wechat", message: result.message, ...(result.deliveryUncertain ? { deliveryUncertain: true } : {}) };
  }

  return {
    async deliver(message) {
      if (input.transport === "direct") return deliverDirect(message);
      if (input.transport !== undefined && input.transport !== "cli") {
        return { ok: false, mode: "wechat", message: "微信发送失败：发送通道配置无效。" };
      }
      let result;
      try {
        result = await runner(openclawPath, [
          "message",
          "send",
          "--channel",
          "openclaw-weixin",
          "--account",
          input.accountId,
          "--target",
          input.target,
          "--message",
          message.message,
          "--json",
        ], input.commandOptions);
      } catch {
        return { ok: false, mode: "wechat", message: "微信发送失败：命令执行异常，发送结果未知。", deliveryUncertain: true };
      }

      if (result.failure) {
        const reasons = {
          timeout: "命令超时，发送结果未知。",
          "output-limit": "命令输出超过上限，发送结果未知。",
          "spawn-error": "命令执行异常，发送结果未知。",
          "invalid-config": "命令运行限制配置无效。",
        };
        return { ok: false, mode: "wechat", message: `微信发送失败：${reasons[result.failure]}`, ...(result.failure !== "invalid-config" ? { deliveryUncertain: true } : {}) };
      }

      if (result.status === 0) {
        return { ok: true, mode: "wechat", message: "openclaw weixin delivery completed" };
      }

      const detail = result.stderr.trim() || result.stdout.trim() || "OpenClaw Weixin delivery failed";
      if (result.status !== null && shouldFallbackToDirectWeixin(detail)) {
        return deliverDirect(message);
      }

      return { ok: false, mode: "wechat", message: "微信发送失败：命令未确认成功，发送结果未知。", deliveryUncertain: true };
    },
  };
}

type DirectWeixinInput = {
  openclawPath: string;
  openclawHome?: string;
  accountId: string;
  target: string;
  message: string;
  clientId?: string;
  directFetch?: OpenClawWeixinDirectFetch;
  directTimeoutMs?: number;
  pluginVersion?: string;
};

type DirectWeixinAccount = {
  baseUrl?: string;
  token?: string;
};

type DirectSendResult = { ok: true } | { ok: false; message: string; deliveryUncertain?: boolean };

// 用已有微信账号和上下文文件直发；供显式 direct 和旧 CLI 未知通道回退共用。
async function sendDirectWeixinMessage(input: DirectWeixinInput): Promise<DirectSendResult> {
  const timeoutMs = input.directTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    return { ok: false, message: "微信直发失败：超时配置无效。" };
  }
  let requestStarted = false;
  try {
    const openclawHome = input.openclawHome || inferOpenClawHome(input.openclawPath);
    const accountPath = join(openclawHome, "openclaw-weixin", "accounts", `${input.accountId}.json`);
    const contextTokensPath = join(openclawHome, "openclaw-weixin", "accounts", `${input.accountId}.context-tokens.json`);
    const account = JSON.parse(await readFile(accountPath, "utf8")) as DirectWeixinAccount;
    const contextTokens = await readJsonRecord(contextTokensPath);
    const baseUrl = requireNonEmpty(account.baseUrl, "微信账号文件缺少 baseUrl。");
    const token = requireNonEmpty(account.token, "微信账号文件缺少 token。");
    const contextToken = contextTokens[input.target];
    const body = JSON.stringify({
      msg: {
        from_user_id: "",
        to_user_id: input.target,
        client_id: input.clientId || buildClientId(),
        message_type: 2,
        message_state: 2,
        item_list: input.message ? [{ type: 1, text_item: { text: input.message } }] : undefined,
        context_token: typeof contextToken === "string" && contextToken.trim() ? contextToken : undefined,
      },
      base_info: {
        channel_version: input.pluginVersion?.trim() || await readWeixinPluginVersion(openclawHome),
      },
    });
    return await withTimeout(timeoutMs, async (signal) => {
      // 从调用传输开始就可能发生远端副作用，异常不能解释成未发送。
      requestStarted = true;
      const response = await (input.directFetch || defaultDirectFetch)(`${trimTrailingSlashes(baseUrl)}/ilink/bot/sendmessage`, {
        method: "POST",
        headers: buildDirectWeixinHeaders({ token, body }),
        body,
        signal,
      });
      if (signal.aborted) throw new DirectSendTimeoutError();
      if (!response.ok) {
        const status = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
          ? `HTTP ${response.status}` : "HTTP 状态异常";
        return { ok: false, message: `微信直发失败：${status}，发送结果未确认。`, deliveryUncertain: true };
      }
      const text = await response.text();
      return parseDirectSendResponse(text);
    });
  } catch (error) {
    return { ok: false, message: error instanceof DirectSendTimeoutError
      ? "微信直发失败：请求或响应读取超时，发送结果未知。"
      : "微信直发失败：账号读取或请求异常，发送结果未确认。", ...(requestStarted ? { deliveryUncertain: true } : {}) };
  }
}

// 插件 2.4.3 的 sendMessage 返回 void、SendMessageResp 为空；仅兼容空回执及数字 ret=0。
function parseDirectSendResponse(text: string): DirectSendResult {
  if (!text.trim()) return { ok: true };
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, message: "微信直发失败：响应不是有效 JSON，发送结果未知。", deliveryUncertain: true };
  }
  // 不能复用将 null、数组等转成空对象的账号文件解析器，否则会误认回执。
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "微信直发失败：响应缺少有效的成功回执，发送结果未确认。", deliveryUncertain: true };
  }
  const payload = value as Record<string, unknown>;
  if (Object.keys(payload).length === 0 || payload.ret === 0) return { ok: true };
  const reason = Number.isSafeInteger(payload.ret) ? `服务返回 ret=${payload.ret}` : "响应缺少有效的成功回执";
  return { ok: false, message: `微信直发失败：${reason}，发送结果未确认。`, ...(!Number.isSafeInteger(payload.ret) ? { deliveryUncertain: true } : {}) };
}

// 仅旧 CLI 明确不认识插件通道时直发，不能把未知发送结果当作重发依据。
function shouldFallbackToDirectWeixin(detail: string): boolean {
  const text = detail.toLowerCase();
  return text.includes("unknown channel") && text.includes("openclaw-weixin");
}

// 按已有目录布局推导账号根目录。
function inferOpenClawHome(openclawPath: string): string {
  return dirname(dirname(openclawPath));
}

// 读取账号上下文文件，不在错误提示中暴露路径或内容。
async function readJsonRecord(path: string): Promise<Record<string, string | number | undefined>> {
  return parseJsonRecord(await readFile(path, "utf8"));
}

// 只接受对象形态的 JSON，其他形态没有成功回执。
function parseJsonRecord(text: string): Record<string, string | number | undefined> {
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, string | number | undefined>;
}

// 校验账号必填值，异常由发送层转换成固定提示。
function requireNonEmpty(value: string | undefined, message: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(message);
  return trimmed;
}

// 读取插件版本作为请求元数据，缺失时保留原兼容行为。
async function readWeixinPluginVersion(openclawHome: string): Promise<string> {
  try {
    const packageJson = parseJsonRecord(await readFile(join(openclawHome, "extensions", "openclaw-weixin", "package.json"), "utf8"));
    const version = packageJson.version;
    return typeof version === "string" && version.trim() ? version.trim() : "unknown";
  } catch {
    return "unknown";
  }
}

// 为单次发送生成标识，不用该标识自动重发。
function buildClientId(): string {
  return `navi-proactive-${Date.now()}-${randomBytes(4).toString("hex")}`;
}

// 清理 URL 尾部斜线，供直发路径拼接。
function trimTrailingSlashes(value: string): string {
  let output = value;
  while (output.endsWith("/")) output = output.slice(0, -1);
  return output;
}

// 组装与插件鉴权方式一致的请求头，内容不得进入错误提示。
function buildDirectWeixinHeaders(input: { token: string; body: string }): Record<string, string> {
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    Authorization: `Bearer ${input.token}`,
    "Content-Length": String(Buffer.byteLength(input.body, "utf8")),
    "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64"),
  };
}

// 默认传输使用原生 fetch，测试通过 directFetch 替换。
async function defaultDirectFetch(url: string, init: Parameters<OpenClawWeixinDirectFetch>[1]): Promise<FetchLikeResponse> {
  return fetch(url, init);
}

// 超时使用独立拒绝分支，即使注入的传输忽略 AbortSignal 也能按时结束等待。
class DirectSendTimeoutError extends Error {}

// 同一个截止时间覆盖请求及正文读取，结束时清理计时器。
async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new DirectSendTimeoutError());
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}
