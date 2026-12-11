// 结构化输出请求参数：给模型声明日历工具调用外形，实际业务校验仍在本地完成。
import { TOOL_NAMES } from "../../tool-contract/index.js";
const calendarToolCallSchema = {
    type: "object",
    required: ["toolName", "arguments"],
    additionalProperties: false,
    properties: {
        toolName: { type: "string", enum: TOOL_NAMES },
        arguments: { type: "object" },
    },
};
// 创建 Calendar Tool Call 的 OpenAI-compatible 结构化输出请求参数。
export function createCalendarToolCallRequestOptions() {
    // Gemini 的 OpenAI-compatible 结构化输出会严格按外层 schema 生成，容易把 arguments 压成空对象。
    // 设置该开关时改回提示词约束，由本地 tool-contract 继续做完整校验。
    if (process.env.NAVI_DISABLE_MODEL_RESPONSE_FORMAT === "1")
        return {};
    return {
        response_format: {
            type: "json_schema",
            json_schema: {
                name: "calendar_tool_call",
                schema: calendarToolCallSchema,
            },
        },
    };
}
