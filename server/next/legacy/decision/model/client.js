// 模型决策适配器：通过注入的 transport 调模型，只接受 toolName + arguments。
import { dialogueModels, DIALOGUE_MODEL_POLICY } from "../../config/dialogue-models.js";
import { composeDialogueReply } from "../../dialogue/reply.js";
import { toolCallToCalendarAction, validateToolCall } from "../../tool-contract/index.js";
import { buildModelDecisionMessages } from "./prompt.js";
import { analyzeSchedule } from "./schedule-analysis.js";
import { prepareConversationToolCall } from "../../state/conversation.js";
import { setPreparedToolMetadata } from "../../state/prepared-tool.js";
import { attachScopeRemainders, scopeRemaindersFromTool } from '../../dialogue/scope-remainder.js';
// 创建模型决策客户端；不直接访问网络，真实调用由外部 transport 注入。
export function createModelDecisionClient(options) {
    return {
        replyToTurn: request => composeDialogueReply(request, { model: request.operations.length >= DIALOGUE_MODEL_POLICY.complexOperations || request.events.length >= DIALOGUE_MODEL_POLICY.largeAgendaEvents ? dialogueModels(options.model).reasoning : dialogueModels(options.model).reply, transport: options.analysisTransport || options.transport }),
        analyzeSchedule: request => analyzeSchedule(request, { model: dialogueModels(options.model).reasoning, transport: options.analysisTransport || options.transport }),
        async decide(request) {
            let messages = buildModelDecisionMessages(request);
            let lastFailure = {
                action: "__malformed_model_output__",
                error: "模型输出不是可解析的工具调用。",
            };
            for (let attempt = 0; attempt < 2; attempt += 1) {
                const response = await options.transport({
                    model: request.text.length >= DIALOGUE_MODEL_POLICY.longInputChars || (request.state.conversation_context?.pending.length || 0) >= DIALOGUE_MODEL_POLICY.ambiguousPendingCount ? dialogueModels(options.model).reasoning : dialogueModels(options.model).decision,
                    messages,
                });
                const parsed = parseToolCallContent(response.content, request);
                if (parsed.ok)
                    return parsed.action;
                lastFailure = parsed.failure;
                if (attempt === 0)
                    messages = buildToolContractRetryMessages(messages, response.content, parsed.message);
            }
            return lastFailure;
        },
    };
}
function parseToolCallContent(content, request) {
    try {
        const parsed = parseToolCall(JSON.parse(content), request);
        if (request.calendarInspection && parsed && typeof parsed === 'object' && 'type' in parsed && parsed.type === 'list_events' && 'forDecision' in parsed && parsed.forDecision === true) {
            const message = '本轮已经完整读取日历，请依据calendarInspection继续原请求，不能再次forDecision。';
            return { ok: false, failure: { action: '__tool_schema_rejected__', error: message }, message };
        }
        if (isToolSchemaRejected(parsed)) {
            return { ok: false, failure: parsed, message: parsed.error };
        }
        return { ok: true, action: parsed };
    }
    catch {
        return {
            ok: false,
            message: "模型输出不是可解析的工具调用。",
            failure: {
                action: "__malformed_model_output__",
                error: "模型输出不是可解析的工具调用。",
            },
        };
    }
}
function isToolSchemaRejected(value) {
    return isRecord(value) && value.action === "__tool_schema_rejected__" && typeof value.error === "string";
}
function buildToolContractRetryMessages(messages, content, message) {
    return [
        ...messages,
        {
            role: "user",
            content: JSON.stringify({
                toolContractError: message,
                previousOutput: trimForRetry(content),
                instruction: "上一轮输出没有通过工具合同。请重新输出一个符合 calendar_tool_call schema 的 {toolName, arguments} 工具调用；不要解释。",
            }),
        },
    ];
}
function trimForRetry(content) {
    return content.length > 1000 ? content.slice(0, 1000) : content;
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
// 模型输出必须先通过工具 Schema，再转入现有内部动作合同。
function parseToolCall(value, request) {
    const prepared = prepareConversationToolCall(value, request);
    const validation = validateToolCall(prepared.value, { sourceText: prepared.sourceText });
    if (!validation.ok) {
        return {
            action: "__tool_schema_rejected__",
            error: validation.message,
            reason: validation.reason,
        };
    }
    const action = { ...toolCallToCalendarAction(validation.call) };
    attachScopeRemainders(action, scopeRemaindersFromTool(prepared.value));
    // 续接元信息只在本次决策中传递，不改变业务动作的可序列化合同。
    setPreparedToolMetadata(action, prepared);
    return action;
}
