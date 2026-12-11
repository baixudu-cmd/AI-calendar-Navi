// 装配既有日历能力所需的模块；目录由宿主配置，业务请求不能指定加载路径。
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 只加载明确列出的模块，避免导入会读取真实配置或启动服务的命令行文件。
export async function loadLegacyCore(directory) {
  if (!path.isAbsolute(directory || '')) throw Error('日程业务模块目录必须是绝对路径');
  const names = {
    api: 'agent-api/index.js', state: 'state/index.js', seed: 'seed-lite/index.js',
    reminders: 'wechat-reminder/index.js', dream: 'memory-dream/index.js',
    memory: 'confirmed-memory/index.js', memoryContracts: 'confirmed-memory/contracts.js',
    tool: 'tool-contract/index.js', conversation: 'state/conversation.js', metadata: 'state/prepared-tool.js',
    scope: 'dialogue/scope-remainder.js', prompt: 'decision/model/prompt.js',
    reply: 'dialogue/reply.js', analysis: 'decision/model/schedule-analysis.js',
    completeness: 'calendar/read-completeness.js', secretary: 'agent-api/secretary-context.js',
    clockPolicy: 'config/clock-policy.js',
    idle: 'state/idle-context.js', conversationLimits: 'state/conversation-records.js',
    dialoguePolicy: 'config/dialogue-models.js',
    proactive: 'live/proactive-briefing.js',
    overview: 'status-overview/index.js',
    availability: 'scheduler/range-planner.js',
    freeWindows: 'scheduler/free-windows.js',
  };
  const entries = await Promise.all(Object.entries(names).map(async ([name, relative]) => [name, await import(pathToFileURL(path.join(directory, relative)).href)]));
  const modules = Object.fromEntries(entries);
  if (modules.tool.WECHAT_TOOL_SCHEMAS) {
    modules.tool = Object.freeze({ ...modules.tool, TOOL_SCHEMAS: modules.tool.WECHAT_TOOL_SCHEMAS });
  }
  return Object.freeze(modules);
}

// 保留原会话核对与时间来源，不让模型伪造历史字段来绕过原业务检查。
export function prepareCoreAction(modules, call, request) {
  const prepared = modules.conversation.prepareConversationToolCall(call, request);
  const checked = modules.tool.validateToolCall(prepared.value, { sourceText: prepared.sourceText, bareClockEvidence: prepared.bareClockEvidence });
  if (!checked.ok) return { action: '__tool_schema_rejected__', error: checked.message, reason: checked.reason };
  const action = { ...modules.tool.toolCallToCalendarAction(checked.call) };
  modules.metadata.setPreparedToolMetadata(action, prepared);
  modules.scope.attachScopeRemainders(action, modules.scope.scopeRemaindersFromTool(prepared.value));
  return action;
}
