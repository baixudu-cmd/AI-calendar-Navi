// OpenAI-compatible 模型 transport：只负责 HTTP 调用和安全错误，不解析日程语义。
import { ModelServiceError } from "./service-error.js";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
// 创建 OpenAI-compatible chat completions transport。
export function createOpenAICompatibleTransport(options) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const baseUrl = options.baseUrl.replace(/\/+$/, "");
    const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
    const fallbackModel = options.fallbackModel?.trim();
    // 超出 Node 定时器范围会被压成 1 毫秒，显式配置必须在有效整数范围内。
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new Error("模型请求 timeoutMs 必须是 1 到 2147483647 之间的整数毫秒。");
    }
    return async ({ model, messages }) => {
        const maxAttempts = process.env.NAVI_MODEL_NO_SAMPLING === "1" ? 1 : 2;
        let requestModel = model;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            const attemptController = new AbortController();
            let receivedResponse = false;
            let timeout;
            try {
                // 同一个期限覆盖响应头和正文；即使注入的 fetch 忽略 abort，也能结束等待。
                const request = (async () => {
                    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${options.apiKey}`,
                            "content-type": "application/json",
                        },
                        body: JSON.stringify({ ...(options.requestOptions || {}), model: requestModel, messages, ...(process.env.NAVI_MODEL_NO_SAMPLING === "1" ? {} : { temperature: 0 }) }),
                        signal: attemptController.signal,
                    });
                    receivedResponse = true;
                    return readModelResponse(response);
                })();
                return await Promise.race([
                    request,
                    new Promise((_resolve, reject) => {
                        timeout = setTimeout(() => {
                            attemptController.abort();
                            reject(new Error("model_timeout"));
                        }, timeoutMs);
                    }),
                ]);
            }
            catch (error) {
                if (attemptController.signal.aborted || (error instanceof Error && error.message === "model_timeout")) {
                    throw new ModelServiceError("timeout", "模型服务调用超时，请检查 provider 响应速度。");
                }
                // 只有明确服务端故障且尚未得到决策时切换一次；鉴权、限流、超时和格式错误不切换。
                if (receivedResponse) {
                    if (attempt < maxAttempts && fallbackModel && fallbackModel !== model && error instanceof ModelServiceError &&
                        error.httpStatus !== undefined && [500, 502, 503, 504].includes(error.httpStatus)) {
                        requestModel = fallbackModel;
                        try {
                            options.onFallback?.({ event: "navi_model_fallback", httpStatus: error.httpStatus });
                        }
                        catch {
                            console.warn("模型切换记录失败。");
                        }
                        continue;
                    }
                    throw error;
                }
                if (attempt < maxAttempts)
                    continue;
                throw new ModelServiceError("network", "模型服务调用失败，请检查网络或 provider 配置。");
            }
            finally {
                if (timeout)
                    clearTimeout(timeout);
            }
        }
        throw new ModelServiceError("network", "模型服务调用失败，请检查网络或 provider 配置。");
    };
}
// 读取模型响应并保留既有安全错误文案，不向外暴露 provider 原始错误。
async function readModelResponse(response) {
    if (!response.ok) {
        throw new ModelServiceError(response.status === 429 ? "rate_limit" : "unavailable", `模型服务返回 ${response.status}，请检查 provider 配置。`, response.status);
    }
    let data;
    try {
        data = await response.json();
    }
    catch {
        throw new ModelServiceError("invalid_response", "模型服务返回格式不可解析。");
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim().length === 0) {
        throw new ModelServiceError("invalid_response", "模型服务没有返回可用文本。");
    }
    return { content };
}
