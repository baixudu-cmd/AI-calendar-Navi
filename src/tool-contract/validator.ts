import { CALENDAR_RUNTIME_PROFILE } from "../config/clock-policy.js";
import { validAppendNotesPatch, updatePatchNotes } from "../contract/update-notes.js";
import type { BareClockEvidence } from "../state/prepared-tool.js";
import {validClarificationMode,type ClarificationMode} from "../contract/clarification-mode.js";
import {normalizeTimeBounds} from '../scheduler/time-bounds.js';
import {normalizeExcludedWindowFields,type ExcludedWindow} from '../scheduler/excluded-windows.js';
import {normalizeMemoryAction,type MemoryAction} from '../confirmed-memory/contracts.js';
import {normalizeEventTargetSelection} from '../contract/event-target.js';
import {validScopeRemainder} from '../dialogue/scope-remainder.js';
// 工具调用校验器：在执行前校验 toolName 和 arguments，危险删除默认失败关闭。

import {getPreparedToolMetadata,setPreparedToolMetadata} from "../state/prepared-tool.js";
import {normalizeDialogueQuery,normalizeConversationReply,type ConversationReplyArguments,COMPOSABLE_ACTIONS,validComposedReschedule} from "../dialogue/contracts.js";
import {normalizeTodoConstraints,type TodoConstraints} from "../contract/todo-constraints.js";
import {normalizeTodoNotes} from "../contract/todo-notes.js";
import { normalizeTodoReminderAt } from "../contract/todo-reminder.js";
import { normalizeImagePreviewConfirmation, type ImagePreviewConfirmation } from "../contract/image-confirmation.js";
import {toolCallToCalendarAction} from "./adapter.js";
import {normalizeBusinessResolution,normalizeTimeAdjustment,type ContextEventReference,type TimeAdjustment} from "../state/business-resolution.js";
import {resolveClarifyDraft,unqualifiedDraftFields,type ClarifyEventDraft} from "../contract/clarify-draft.js";
import type {
  AvailabilityMessageArguments,
  CreateClarification,
  EventDraft,
  EventUpdatePatch,
  EventQueryReference,
  RecurrenceRuleDraft,
  ScheduleContextRef,
  SchedulePreferredWindow,
  SettingsSummaryTopic,
  TodoPatch,
  TodoTarget,
} from "../contract/index.js";
import { normalizeRecurrenceRule } from "../contract/recurrence.js";
import { normalizeAvailabilityMessage, normalizeCreateClarification } from "../contract/index.js";
import { hasValidEventParameterShape } from "../contract/event-parameters.js";
import {normalizeRangeAction,type RangePlanningAction,type RangeConfirmAction} from "../contract/range-plan.js";
import { COMPOSABLE_TOOL_NAMES, TOOL_NAMES, type CalendarToolName } from "./schemas.js";
import { hasStartTimeEvidence } from "./time-evidence.js";
import { businessQuestionForMissing, isBusinessSettingsTopic, normalizeBusinessMissing } from "../business-scope/index.js";

export type ToolTargetReference =
  | { kind: "last_event" }
  | { kind: "briefing_item"; itemNumber: number }
  | { kind: "recent_event_item"; itemNumber: number }
  | EventQueryReference;
export type ToolDeleteEventsQuery = { date: string } | { range: { startDate: string; endDate: string } };
export type ToolScheduleItem = {
  preferredStartTime?:string;
  preferredEndTime?:string|null;
  excludedWindows?: ExcludedWindow[];
  excludedWindowsEstimated?: boolean;
  title?: string;
  target?: ToolTodoTarget;
  sourceIds?: string[];
  durationMinutes?: number;
  durationEstimated?: boolean;
  location?: string;
  reminderMinutes?: number | number[];
  notes?: string;
};
export type ToolScheduleItemChange = {
  preferredStartTime?:string;
  preferredEndTime?:string|null;
  excludedWindows?: ExcludedWindow[];
  excludedWindowsEstimated?: boolean;
  itemNumber?: number;
  date?: string;
  startTime?: string;
  title?: string;
  location?: string;
  reminderMinutes?: number | number[];
  notes?: string;
};
export type ToolTodoTarget = TodoTarget;
export type ToolTodoPatch = TodoPatch;
export type ToolUpdateTarget = ToolTargetReference | ContextEventReference;

type ToolUpdateDraft = { target: ToolUpdateTarget; patch: EventUpdatePatch; adjustment?: TimeAdjustment };

export type CalendarToolCall =
  | {toolName:'assistant.manage_memory';arguments:Omit<Extract<MemoryAction,{type:'manage_memory'}>,'type'>}
  | {toolName:'assistant.confirm_memory';arguments:Omit<Extract<MemoryAction,{type:'confirm_memory'}>,'type'>}
  | {toolName:"assistant.review_agenda";arguments:import("../contract/index.js").EventQuery}
  | {toolName:"calendar.draft_availability_message";arguments:AvailabilityMessageArguments}
  | {toolName:"assistant.reply";arguments:ConversationReplyArguments}
  | {toolName:"assistant.compose_turn";arguments:{actions:import("../contract/index.js").CalendarAction[]}}
  | {toolName:"calendar.plan_range";arguments:Omit<RangePlanningAction,"type">}
  | {toolName:"calendar.confirm_plan";arguments:Omit<RangeConfirmAction,"type">}
  | { toolName: "calendar.create_event"; arguments: EventDraft }
  | { toolName: "calendar.create_recurring_event"; arguments: EventDraft & { recurrence: RecurrenceRuleDraft } }
  | { toolName: "calendar.create_reminder"; arguments: EventDraft & { reminderAtStart: true } }
  | { toolName: "calendar.create_events"; arguments: { events: EventDraft[] } }
  | { toolName: "calendar.confirm_image_preview"; arguments: ImagePreviewConfirmation }
  | { toolName: "calendar.create_and_clarify"; arguments: { events: EventDraft[]; clarification: CreateClarification } }
  | {
      toolName: "calendar.create_and_propose_schedule";
      arguments: {
        events: EventDraft[];
        date?: string;
        items: ToolScheduleItem[];
        preferredStartTime?: string;
      preferredEndTime?: string|null;
        preferredWindow?: SchedulePreferredWindow;
        optionCount?: number;
      };
    }
  | { toolName: "calendar.list_events"; arguments: { date?: string; range?: { startDate: string; endDate: string }; forDecision?: boolean } }
  | { toolName: "calendar.analyze_schedule"; arguments: { date?: string; range?: { startDate: string; endDate: string } } }
  | { toolName: "calendar.update_event"; arguments: ToolUpdateDraft }
  | {
      toolName: "calendar.update_and_create_events";
      arguments: { updates: ToolUpdateDraft[]; events: EventDraft[] } | { recoveryId: string; target?: ToolUpdateTarget };
    }
  | {
      toolName: "calendar.propose_schedule";
      arguments: {
        date?: string;
        items: ToolScheduleItem[];
        autoCreate?: boolean;
        preferredStartTime?: string;
      preferredEndTime?: string|null;
        preferredWindow?: SchedulePreferredWindow;
        optionCount?: number;
        contextRef?: ScheduleContextRef;
      };
    }
  | { toolName: "calendar.confirm_schedule"; arguments: { confirmed: boolean; optionNumber?: number; itemChanges?: ToolScheduleItemChange[] } }
  | {
      toolName: "assistant.remember_todo";
      arguments: {
        notes?: string;
        title: string;
        durationMinutes?:number;durationEstimated?:boolean;priority?:1|2|3;deadline?:string;splitAllowed?:boolean;minBlockMinutes?:number;
        autoSchedule?: boolean;
        date?: string;
        preferredWindow?: SchedulePreferredWindow;
        startTime?: string;
        recurrence?: RecurrenceRuleDraft;
        reminderAt?: string;
        reminderAtStart?: boolean;
      };
    }
  | { toolName: "assistant.manage_todos"; arguments: { operation: "list"; limit?: number } }
  | { toolName: "assistant.manage_todos"; arguments: { operation: "list_shelved"; limit?: number } }
  | { toolName: "assistant.manage_todos"; arguments: { operation: "complete" | "delete" | "shelve" | "restore"; target: ToolTodoTarget } }
  | { toolName: "assistant.manage_todos"; arguments: { operation: "update"; target: ToolTodoTarget; patch: ToolTodoPatch } }
  | { toolName: "calendar.delete_event"; arguments: { target: ToolTargetReference; confirmed?:boolean } }
  | { toolName: "calendar.delete_events"; arguments: { query: ToolDeleteEventsQuery } }
  | { toolName: "calendar.confirm_delete"; arguments: { confirmed: boolean; itemNumbers?: number[] } }
  | { toolName: "calendar.confirm_create"; arguments: { confirmed: boolean; optionNumber?: 1 | 2; confirmationRef?: string } }
  | { toolName: "calendar.daily_briefing"; arguments: { briefingType: "morning" | "evening"; date?: string } }
  | { toolName: "assistant.scope_decline"; arguments: Record<string, never> }
  | { toolName: "assistant.settings_summary"; arguments: { topic?: SettingsSummaryTopic } }
  | { toolName: "assistant.status_overview"; arguments: Record<string, never> }
  | { toolName: "assistant.dismiss_context"; arguments: Record<string, never> }
  | { toolName: "assistant.clarify"; arguments: { question: string; missing: string[]; responseMode?:ClarificationMode; createDraft?: ClarifyEventDraft; resolution?:import("../state/business-resolution.js").BusinessResolution } };

export type ToolValidationFailureReason =
  | "malformed_tool_call"
  | "unknown_tool"
  | "missing_arguments"
  | "invalid_arguments"
  | "guard_rejected";

export type ToolValidationResult =
  | { ok: true; call: CalendarToolCall }
  | { ok: false; reason: ToolValidationFailureReason; message: string };

export type ToolValidationOptions = {
  sourceText?: string;
  bareClockEvidence?: BareClockEvidence;
};

type ToolValidationFailure = Extract<ToolValidationResult, { ok: false }>;
type EventDraftValidationResult =
  | { ok: true; event: EventDraft }
  | ToolValidationFailure;
type EventDraftGuardOptions = {
  allowSourceIdsTimeEvidence?: boolean;
};

const TOOL_NAME_SET = new Set<string>(TOOL_NAMES);

// 校验模型工具调用；这里只处理参数合同，不执行任何日历动作。
export function validateToolCall(value: unknown, options: ToolValidationOptions = {}): ToolValidationResult {
  if (!isRecord(value) || typeof value.toolName !== "string" || !isRecord(value.arguments)) {
    return fail("malformed_tool_call", "工具调用需要包含 toolName 和 arguments。");
  }
  if(!validScopeRemainder(value.scopeRemainder))return fail('invalid_arguments','未处理业务标记只允许external_communication枚举，不能填写自由回复。');

  if (!TOOL_NAME_SET.has(value.toolName)) {
    return fail("unknown_tool", `不支持的工具：${value.toolName}`);
  }

  switch (value.toolName as CalendarToolName) {
    case 'assistant.manage_memory':case 'assistant.confirm_memory':{const type=value.toolName==='assistant.manage_memory'?'manage_memory':'confirm_memory',action=normalizeMemoryAction(type,value.arguments);if(!action)return fail('invalid_arguments','记忆参数不合法：propose必须把kind和具体字段放arguments.memory内；alias还需entityKind:organization/person/project、alias、canonical；time_window需scope、window、mode。list只带operation，revoke带operation和entryId。尚未保存。');const {type:ignored,...args}=action;return {ok:true,call:{toolName:value.toolName,arguments:args} as CalendarToolCall};}
    case "assistant.review_agenda":{const query=normalizeDialogueQuery(value.arguments);return query?{ok:true,call:{toolName:"assistant.review_agenda",arguments:query}}:fail("invalid_arguments","请指定31天以内的安排范围。");}
    case "assistant.reply":{if(Object.keys(value.arguments).some(key=>!["kind","query"].includes(key)))return fail("invalid_arguments","对话只接受回应类型和本轮只读日期焦点。");const action=normalizeConversationReply(value.arguments);if(!action)return fail("invalid_arguments","讨论日期需要合法且不超过31天；简短回应不能附带查询。");const {type:ignored,...args}=action;return {ok:true,call:{toolName:"assistant.reply",arguments:args}};}
    case "assistant.compose_turn":return validateComposedTurn(value.arguments,options);
    case "calendar.create_event":
      return validateCreateEvent(value.arguments, options);
    case "calendar.create_recurring_event":
      return validateCreateRecurringEvent(value.arguments, options);
    case "calendar.create_reminder":
      return validateCreateReminder(value.arguments, options);
    case "calendar.create_events":
      return validateCreateEvents(value.arguments, options);
    case "calendar.create_and_propose_schedule":
      return validateCreateAndProposeSchedule(value.arguments, options);
    case "calendar.create_and_clarify":
      if (Object.keys(value).some((key) => key !== "toolName" && key !== "arguments" && key !== 'scopeRemainder')) return fail("malformed_tool_call", "工具调用只能包含 toolName、arguments和枚举未处理项。");
      return validateCreateAndClarify(value.arguments, options);
    case "calendar.analyze_schedule": {
      if (value.arguments.date !== undefined && value.arguments.range !== undefined) return fail("invalid_arguments", "分析日期和范围只能选择一种。");
      if (Object.keys(value.arguments).some(key => !["date", "range"].includes(key))) return fail("invalid_arguments", "分析只接受日期范围，不能携带写入动作。");
      const query = validateListEvents(value.arguments);
      if (!query.ok || query.call.toolName !== "calendar.list_events") return query;
      const range = query.call.arguments.range;
      if (range && (range.endDate < range.startDate || Date.parse(range.endDate) - Date.parse(range.startDate) > 30 * 86400000)) return fail("invalid_arguments", "分析范围需要按日期顺序，且一次不超过31天。");
      return { ok: true, call: { toolName: "calendar.analyze_schedule", arguments: query.call.arguments } };
    }
    case "calendar.list_events":
      return validateListEvents(value.arguments);
    case 'calendar.draft_availability_message': {
      const arguments_ = normalizeAvailabilityMessage(value.arguments);
      return arguments_ ? { ok: true, call: { toolName: 'calendar.draft_availability_message', arguments: arguments_ } }
        : fail('invalid_arguments', '请提供两周内要查的 1–7 天，以及用户明确要求的时段和用时。');
    }
    case "calendar.update_event":
      return validateUpdateEvent(value.arguments);
    case "calendar.update_and_create_events":
      return validateUpdateAndCreateEvents(value.arguments, options);
    case "calendar.plan_range":
    case "calendar.confirm_plan": {
      const raw=value.arguments,changes=[...(Array.isArray(raw.tasks)?raw.tasks:[]),...(Array.isArray(raw.taskChanges)?raw.taskChanges:[])];
      if(options.sourceText!==undefined&&changes.some((c:any)=>c?.startTime!==undefined&&c.startTime!==null&&!hasStartTimeEvidence(c,options.sourceText!)))return fail('guard_rejected','指定规划时刻需要本轮原文证据；只说确认不能悄悄改时。');
      const result=normalizeRangeAction(value.toolName==="calendar.plan_range"?"plan_range":"confirm_plan",value.arguments);
      if(!result.ok)return fail("invalid_arguments",result.message);
      const {type,...args}=result.action;
      return type==="plan_range"?{ok:true,call:{toolName:"calendar.plan_range",arguments:args as Omit<RangePlanningAction,"type">}}:{ok:true,call:{toolName:"calendar.confirm_plan",arguments:args as Omit<RangeConfirmAction,"type">}};
    }
    case "calendar.propose_schedule":
      return validateProposeSchedule(value.arguments);
    case "calendar.confirm_schedule":
      return validateConfirmSchedule(value.arguments);
    case "assistant.remember_todo":
      return validateRememberTodo(value.arguments, options);
    case "assistant.remind_todo":
      return validateTimedTodoReminder(value.arguments, options);
    case "assistant.manage_todos":
      return validateManageTodos(value.arguments);
    case "calendar.delete_event":
      return validateDeleteEvent(value.arguments);
    case "calendar.delete_events":
      return validateDeleteEvents(value.arguments);
    case "calendar.confirm_delete":
      return validateConfirmDelete(value.arguments);
    case "calendar.confirm_create":
      return validateConfirmCreate(value.arguments);
    case "calendar.confirm_image_preview": {
      const confirmation = normalizeImagePreviewConfirmation(value.arguments);
      return confirmation
        ? { ok: true, call: { toolName: "calendar.confirm_image_preview", arguments: confirmation } }
        : fail("invalid_arguments", "请使用当前截图草案的确认引用、原有编号和明确说出的新时间。");
    }
    case "calendar.daily_briefing":
      return validateDailyBriefing(value.arguments);
    case "assistant.scope_decline":
      if (Object.keys(value.arguments).length || Object.keys(value).some(key => key !== "toolName" && key !== "arguments" && key !== 'scopeRemainder')) return fail("invalid_arguments", "范围拒绝不接受自定义正文。");
      return scopeDeclineCall();
    case "assistant.settings_summary":
      return validateSettingsSummary(value.arguments);
    case "assistant.status_overview":
      return { ok: true, call: { toolName: "assistant.status_overview", arguments: {} } };
    case "assistant.dismiss_context":
      return { ok: true, call: { toolName: "assistant.dismiss_context", arguments: {} } };
    case "assistant.clarify":
      return validateClarify(value.arguments,options);
  }

  return fail("unknown_tool", `不支持的工具：${value.toolName}`);
}

function validateManageTodos(value: Record<string, unknown>): ToolValidationResult {
  if (value.operation !== "list" && value.operation !== "list_shelved" && value.operation !== "complete" && value.operation !== "delete" && value.operation !== "shelve" && value.operation !== "restore" && value.operation !== "update") {
    return fail("invalid_arguments", "待推进管理需要 operation。");
  }

  if (value.operation === "list") {
    return {
      ok: true,
      call: {
        toolName: "assistant.manage_todos",
        arguments: {
          operation: "list",
          ...(Number.isInteger(value.limit) && Number(value.limit) > 0 ? { limit: Number(value.limit) } : {}),
        },
      },
    };
  }

  if (value.operation === "list_shelved") {
    return {
      ok: true,
      call: {
        toolName: "assistant.manage_todos",
        arguments: {
          operation: "list_shelved",
          ...(Number.isInteger(value.limit) && Number(value.limit) > 0 ? { limit: Number(value.limit) } : {}),
        },
      },
    };
  }

  if (!isRecord(value.target)) return fail("missing_arguments", "待推进管理需要 target。");
  const target = normalizeTodoTarget(value.target);
  if (!target) return fail("invalid_arguments", "target 需要 seedId、itemNumber、title 或 group。");

  if (value.operation === "update") {
    if (!isRecord(value.patch)) return fail("missing_arguments", "待推进修改需要 patch。");
    const patch = normalizeTodoPatch(value.patch);
    if (!patch) return fail("invalid_arguments", "patch 需要 title、合法 targetDate、reminderAt 或 clearReminder。");
    return { ok: true, call: { toolName: "assistant.manage_todos", arguments: { operation: "update", target, patch } } };
  }

  return { ok: true, call: { toolName: "assistant.manage_todos", arguments: { operation: value.operation, target } } };
}

function validateCreateEvent(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  const draftResult = validateEventDraft(value, options);
  if (!draftResult.ok) return draftResult;

  return {
    ok: true,
    call: {
      toolName: "calendar.create_event",
      arguments: draftResult.event,
    },
  };
}

function validateCreateReminder(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  const draftResult = validateEventDraft(value, options, { allowSourceIdsTimeEvidence: true });
  if (!draftResult.ok) return draftResult;

  return {
    ok: true,
    call: {
      toolName: "calendar.create_reminder",
      arguments: { ...draftResult.event, reminderAtStart: true },
    },
  };
}

function validateCreateRecurringEvent(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  const draftResult = validateEventDraft(value, options);
  if (!draftResult.ok) return draftResult;
  if (!isRecord(value.recurrence)) return fail("missing_arguments", "重复日程需要 recurrence。");

  const recurrence = normalizeRecurrenceRule(value.recurrence, draftResult.event.date);
  if (!recurrence) return fail("invalid_arguments", "重复规则无效，请核对频率、间隔和结束条件。");

  return {
    ok: true,
    call: {
      toolName: "calendar.create_recurring_event",
      arguments: { ...draftResult.event, recurrence },
    },
  };
}

function validateCreateEvents(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  if (!Array.isArray(value.events)) return fail("missing_arguments", "批量创建需要 events。");
  if (value.events.length < 2 || value.events.length > 5) {
    return fail("invalid_arguments", "批量创建一次只支持 2 到 5 个日程。");
  }

  const events: EventDraft[] = [];
  for (const event of value.events) {
    if (!isRecord(event)) return fail("invalid_arguments", "events 里的每一项都必须是对象。");
    const draftResult = validateEventDraft(event, options);
    if (!draftResult.ok) return draftResult;
    events.push(draftResult.event);
  }

  return {
    ok: true,
    call: {
      toolName: "calendar.create_events",
      arguments: { events },
    },
  };
}

function validateCreateAndProposeSchedule(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  if (!Array.isArray(value.events)) return fail("missing_arguments", "混合处理需要 events。");
  if (value.events.length < 1 || value.events.length > 5) {
    return fail("invalid_arguments", "混合处理一次只支持 1 到 5 个明确日程。");
  }

  const events: EventDraft[] = [];
  for (const event of value.events) {
    if (!isRecord(event)) return fail("invalid_arguments", "events 里的每一项都必须是对象。");
    const draftResult = validateEventDraft(event, options);
    if (!draftResult.ok) return draftResult;
    events.push(draftResult.event);
  }

  const schedule = validateProposeSchedule(value);
  if (!schedule.ok) return schedule;
  const scheduleArguments = schedule.call.toolName === "calendar.propose_schedule" ? schedule.call.arguments : undefined;
  if (!scheduleArguments || scheduleArguments.items.length === 0) return fail("missing_arguments", "混合处理需要至少一个待推荐事项。");

  return {
    ok: true,
    call: {
      toolName: "calendar.create_and_propose_schedule",
      arguments: {
        events,
        ...(scheduleArguments.date ? { date: scheduleArguments.date } : {}),
        items: scheduleArguments.items,
        ...(scheduleArguments.preferredStartTime ? { preferredStartTime: scheduleArguments.preferredStartTime } : {}),
        ...(scheduleArguments.preferredEndTime!==undefined?{preferredEndTime:scheduleArguments.preferredEndTime}:{}),
        ...(scheduleArguments.preferredWindow ? { preferredWindow: scheduleArguments.preferredWindow } : {}),
        ...(scheduleArguments.optionCount ? { optionCount: scheduleArguments.optionCount } : {}),
      },
    },
  };
}

// 新组合工具复用原创建时间证据门禁，不把未定草稿交给创建流程。
function validateCreateAndClarify(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  if (Object.keys(value).some((key) => !["events", "clarification"].includes(key))) return fail("invalid_arguments", "创建追问只接受 events 和 clarification。");
  if (!Array.isArray(value.events) || value.events.length < 1 || value.events.length > 5) return fail("invalid_arguments", "创建追问需要 1 到 5 个明确日程。");
  const events: EventDraft[] = [];
  for (const event of value.events) {
    if (!isRecord(event) || !hasValidEventParameterShape(event)) return fail("invalid_arguments", "events 包含未支持或格式不合法的字段。");
    const draftResult = validateEventDraft(event, options);
    if (!draftResult.ok) return draftResult;
    events.push(draftResult.event);
  }
  const clarification = normalizeCreateClarification(value.clarification);
  if (!clarification) return fail("invalid_arguments", "追问只允许缺 date 或 startTime，草稿须保留标题和已知字段，不得填写所缺日期或时间。");
  const draft = (value.clarification as Record<string, unknown>).createDraft as Record<string, unknown>;
  if (draft.startTime !== undefined && options.sourceText !== undefined && !hasStartTimeEvidence(draft, options.sourceText)) {
    return fail("guard_rejected", "草稿中已知的开始时间也需要原文时间证据。");
  }
  return { ok: true, call: { toolName: "calendar.create_and_clarify", arguments: { events, clarification } } };
}


function validateEventDraft(
  value: Record<string, unknown>,
  options: ToolValidationOptions,
  guardOptions: EventDraftGuardOptions = {},
): EventDraftValidationResult {
  const missing = ["title", "date", "startTime"].filter((key) => !isNonEmptyString(value[key]));
  if (missing.length > 0) return fail("missing_arguments", `缺少参数：${missing.join(", ")}`);
  const invalid = invalidEventDateTime(value, ["date", "endDate", "startTime", "endTime"]);
  if (invalid) return fail("invalid_arguments", `参数格式不合法：${invalid}`);
  if (
    options.sourceText !== undefined &&
    !hasStartTimeEvidence(value,options.sourceText,{bareClockEvidence:options.bareClockEvidence}) &&
    !(guardOptions.allowSourceIdsTimeEvidence && hasSourceIds(value))
  ) {
    return fail("guard_rejected", "创建日程需要原文里的开始时间证据；如果是系统推荐时间，请改用 calendar.propose_schedule。");
  }

  return {
    ok: true,
    event: normalizeEventDraft(value) as EventDraft,
  };
}

function validateListEvents(value: Record<string, unknown>): ToolValidationResult {
  if(value.forDecision!==undefined&&typeof value.forDecision!=="boolean")return fail("invalid_arguments","forDecision 只能为布尔值。");
  if(value.forDecision===true){const query=normalizeDialogueQuery(value);return query?{ok:true,call:{toolName:"calendar.list_events",arguments:{...query,forDecision:true}}}:fail("invalid_arguments","本轮日历核对只能读取明确日期或最多31天的范围。");}
  if (isNonEmptyString(value.date)) {
    if (!isValidDate(value.date)) return fail("invalid_arguments", "date 不是合法日期。");
    return { ok: true, call: { toolName: "calendar.list_events", arguments: { date: value.date } } };
  }

  if (isRecord(value.range)) {
    if (!isNonEmptyString(value.range.startDate) || !isNonEmptyString(value.range.endDate)) {
      return fail("missing_arguments", "range 需要 startDate 和 endDate。");
    }
    if (!isValidDate(value.range.startDate) || !isValidDate(value.range.endDate)) {
      return fail("invalid_arguments", "range 日期不合法。");
    }

    return {
      ok: true,
      call: {
        toolName: "calendar.list_events",
        arguments: { range: { startDate: value.range.startDate, endDate: value.range.endDate } },
      },
    };
  }

  return fail("missing_arguments", "查询日程需要 date 或 range。");
}

function validateUpdateEvent(value: Record<string, unknown>): ToolValidationResult {
  if (isRecord(value.patch) && !validAppendNotesPatch(value.patch)) return fail("invalid_arguments", "追加备注需要明确文字，不能同时替换整段备注。");
  if(isRecord(value.patch)&&Object.entries(value.patch).some(([key,field])=>["location","notes"].includes(key)&&(typeof field!=="string"||field.length>2000)))return fail("invalid_arguments","地点或备注格式无效，尚未修改。");
  const contextTarget=isRecord(value.target)&&value.target.kind==='context_event'&&Object.keys(value.target).every(key=>['kind','ref'].includes(key))&&typeof value.target.ref==='string'&&/^event-ref:[a-f0-9]{24}$/.test(value.target.ref)?{kind:'context_event' as const,ref:value.target.ref}:undefined;
  if(value.adjustment!==undefined){const adjustment=normalizeTimeAdjustment(value.adjustment);const target=contextTarget||(isRecord(value.target)?normalizeTarget(value.target):null);const patch=isRecord(value.patch)?updatePatchNotes(value.patch,normalizeEventDraft(value.patch)):{};if(!adjustment||!target||value.patch!==undefined&&!isRecord(value.patch)||Object.keys(patch).some(key=>['date','startTime','endDate','endTime'].includes(key)))return fail('invalid_arguments','相对时间调整条件无效，尚未修改。');return {ok:true,call:{toolName:'calendar.update_event',arguments:{target,patch,adjustment}}};}
  if (!isRecord(value.target) || !isRecord(value.patch)) {
    return fail("missing_arguments", "修改日程需要 target 和 patch。");
  }

  const target = contextTarget||normalizeTarget(value.target);
  if (!target) return fail("guard_rejected", "修改日程需要本地引用，或结构化的日期、时间段、标题查询。");
  if (Object.keys(value.patch).length === 0) return fail("missing_arguments", "修改日程需要 patch。");

  const invalid = invalidEventDateTime(value.patch, ["date", "endDate", "startTime", "endTime"]);
  if (invalid) return fail("invalid_arguments", `参数格式不合法：${invalid}`);

  const patch = updatePatchNotes(value.patch, normalizeEventDraft(value.patch));
  if (!hasExecutablePatch(patch)) return fail("missing_arguments", "patch 没有可执行的修改内容。");

  return { ok: true, call: { toolName: "calendar.update_event", arguments: { target, patch } } };
}

function validateUpdateAndCreateEvents(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  // 旧组合的续办编号只接受原目标的消歧，所有其他步骤仍从服务端回执恢复。
  if (value.recoveryId !== undefined) {
    if (CALENDAR_RUNTIME_PROFILE === "standalone") return fail("invalid_arguments", "该入口的组合修改需要 updates 和 events。");
    if (typeof value.recoveryId !== "string" || !/^update-create:[a-f0-9-]{36}$/.test(value.recoveryId)
      || Object.keys(value).some(key => !["recoveryId", "target"].includes(key))) {
      return fail("invalid_arguments", "组合续接编号无效，尚未执行。");
    }
    const check = value.target === undefined ? undefined : validateUpdateEvent({ target: value.target, patch: { location: "核对" } });
    if (check && !check.ok) return check;
    const target = check?.ok && check.call.toolName === "calendar.update_event" ? check.call.arguments.target : undefined;
    return { ok: true, call: { toolName: "calendar.update_and_create_events", arguments: {
      recoveryId: value.recoveryId,
      ...(target ? { target } : {}),
    } } };
  }
  if (value.target !== undefined) return fail("invalid_arguments", "新组合不能夹带旧选择编号，尚未执行。");
  if (!Array.isArray(value.updates)) return fail("missing_arguments", "组合修改需要 updates。");
  if (!Array.isArray(value.events)) return fail("missing_arguments", "组合修改需要 events。");
  if (value.updates.length < 1 || value.updates.length > 5) return fail("invalid_arguments", "组合修改一次只支持 1 到 5 个修改。");
  if (value.events.length < 1 || value.events.length > 5) return fail("invalid_arguments", "组合修改一次只支持 1 到 5 个新日程。");

  const updates: ToolUpdateDraft[] = [];
  for (const update of value.updates) {
    if (!isRecord(update)) return fail("invalid_arguments", "updates 里的每一项都必须是对象。");
    const normalized = validateUpdateEvent(update);
    if (!normalized.ok) return normalized;
    if (normalized.call.toolName !== "calendar.update_event") return fail("invalid_arguments", "updates 只能包含修改动作。");
    if (CALENDAR_RUNTIME_PROFILE === "standalone" && (normalized.call.arguments.target.kind === "context_event" || normalized.call.arguments.adjustment)) {
      return fail("guard_rejected", "当前候选和相对调整请使用单独修改工具。");
    }
    updates.push(normalized.call.arguments);
  }

  const events: EventDraft[] = [];
  for (const event of value.events) {
    if (!isRecord(event)) return fail("invalid_arguments", "events 里的每一项都必须是对象。");
    const draftResult = validateEventDraft(event, options);
    if (!draftResult.ok) return draftResult;
    events.push(draftResult.event);
  }

  return { ok: true, call: { toolName: "calendar.update_and_create_events", arguments: { updates, events } } };
}

function validateProposeSchedule(value: Record<string, unknown>): ToolValidationResult {
  const bounds=normalizeTimeBounds(value,true);if(!bounds)return fail("invalid_arguments","可安排时间需要有效的开始下界和结束上界。");
  if (value.date !== undefined && (!isNonEmptyString(value.date) || !isValidDate(value.date))) return fail("invalid_arguments", "排程推荐需要合法 date。");
  if (value.preferredStartTime !== undefined && (!isNonEmptyString(value.preferredStartTime) || !isValidTime(value.preferredStartTime))) {
    return fail("invalid_arguments", "排程偏好时间需要合法 preferredStartTime。");
  }
  if (value.preferredWindow !== undefined && !isSchedulePreferredWindow(value.preferredWindow)) {
    return fail("invalid_arguments", "排程偏好时段需要是 morning、afternoon、evening 或 later。");
  }
  if (value.optionCount !== undefined && (!Number.isInteger(value.optionCount) || Number(value.optionCount) < 1 || Number(value.optionCount) > 5)) {
    return fail("invalid_arguments", "排程推荐候选数量需要是 1 到 5。");
  }
  if (value.contextRef !== undefined && !isScheduleContextRef(value.contextRef)) {
    return fail("invalid_arguments", "排程续接引用只能是 pending_schedule。");
  }
  if (value.items !== undefined && (!Array.isArray(value.items) || value.items.length > 5)) {
    return fail("invalid_arguments", "排程推荐最多支持 5 个事项。");
  }

  const items: ToolScheduleItem[] = [];
  for (const item of Array.isArray(value.items) ? value.items : []) {
    if (!isRecord(item)) return fail("invalid_arguments", "排程事项必须是对象。");
    if(item.durationEstimated!==undefined&&typeof item.durationEstimated!=='boolean')return fail('invalid_arguments','排程用时估计标记必须是布尔值。');
    const itemBounds=normalizeTimeBounds(item,true);if(!itemBounds)return fail("invalid_arguments","事项可安排时间窗口无效。");
    const excluded=normalizeExcludedWindowFields(item);if(!excluded)return fail('invalid_arguments','排程禁排时段或暂拟标记无效。');
    const target = isRecord(item.target) ? normalizeTodoTarget(item.target) : null;
    if (item.target !== undefined && !target) return fail("invalid_arguments", "排程事项 target 需要 seedId、itemNumber、title 或 group。");
    if (!isNonEmptyString(item.title) && !target) return fail("invalid_arguments", "排程事项需要 title 或 target。");
    items.push({
      ...excluded,
      ...itemBounds,
      ...(isNonEmptyString(item.title) ? { title: item.title } : {}),
      ...(target ? { target } : {}),
      ...(Array.isArray(item.sourceIds) ? { sourceIds: item.sourceIds.filter(isNonEmptyString) } : {}),
      ...(Number.isInteger(item.durationMinutes) && Number(item.durationMinutes) > 0 ? { durationMinutes: Number(item.durationMinutes) } : {}),
      ...(typeof item.durationEstimated==='boolean'?{durationEstimated:item.durationEstimated}:{}),
      ...(isNonEmptyString(item.location) ? { location: item.location } : {}),
      ...(normalizeReminderMinutes(item.reminderMinutes) !== undefined ? { reminderMinutes: normalizeReminderMinutes(item.reminderMinutes) } : {}),
      ...(typeof item.notes === "string" ? { notes: item.notes } : {}),
    });
  }

  return {
    ok: true,
    call: {
      toolName: "calendar.propose_schedule",
      arguments: {
        ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
        items,
        ...(typeof value.autoCreate === "boolean" ? { autoCreate: value.autoCreate } : {}),
        ...bounds,
        ...(isSchedulePreferredWindow(value.preferredWindow) ? { preferredWindow: value.preferredWindow } : {}),
        ...(Number.isInteger(value.optionCount) ? { optionCount: Number(value.optionCount) } : {}),
        ...(isScheduleContextRef(value.contextRef) ? { contextRef: value.contextRef } : {}),
      },
    },
  };
}

function isSchedulePreferredWindow(value: unknown): value is SchedulePreferredWindow {
  return value === "morning" || value === "afternoon" || value === "evening" || value === "later";
}

function isScheduleContextRef(value: unknown): value is ScheduleContextRef {
  return value === "pending_schedule";
}

// 选定定时提醒必须提交时间和证据，避免静默变成一条没有通知的记录。
function validateTimedTodoReminder(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  if (Object.keys(value).some(key => !['title', 'reminderAt', 'startTimeEvidence', 'notes'].includes(key)) ||
      !isNonEmptyString(value.startTimeEvidence) || value.startTimeEvidence.length > 300 || !normalizeTodoReminderAt(value.reminderAt))
    return fail('invalid_arguments', '定时提醒要有明确日期、钟点和原话里的时间。');
  return validateRememberTodo(value, options);
}

function validateRememberTodo(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  const notes=normalizeTodoNotes(value);if(!notes)return fail("invalid_arguments","待办备注需要不超过2000字的文本。");
  const constraints=normalizeTodoConstraints(value);if(!constraints)return fail("invalid_arguments","待办时长、截止日或优先顺序无效。");
  if (!isNonEmptyString(value.title)) return fail("missing_arguments", "待推进事项需要 title。");
  if (value.date !== undefined && (!isNonEmptyString(value.date) || !isValidDate(value.date))) {
    return fail("invalid_arguments", "待推进事项的 date 不合法。");
  }
  if (value.startTime !== undefined && (!isNonEmptyString(value.startTime) || !isValidTime(value.startTime))) {
    return fail("invalid_arguments", "待推进事项的 startTime 不合法。");
  }
  if (value.preferredWindow !== undefined && !isSchedulePreferredWindow(value.preferredWindow)) {
    return fail("invalid_arguments", "待推进事项的 preferredWindow 不合法。");
  }
  const recurrence = normalizeRecurrenceRule(value.recurrence, typeof value.date === "string" ? value.date : undefined);
  if (value.recurrence !== undefined && !recurrence) return fail("invalid_arguments", "待推进事项的 recurrence 不合法。");
  const reminderAt = normalizeTodoReminderAt(value.reminderAt);
  if (value.reminderAt !== undefined && (!reminderAt || recurrence))
    return fail("invalid_arguments", "单次提醒时间需要合法的日期和钟点。");
  if (reminderAt && options.sourceText !== undefined &&
      !hasStartTimeEvidence({ startTime: reminderAt.slice(11), startTimeEvidence: value.startTimeEvidence || options.sourceText }, options.sourceText, { bareClockEvidence: options.bareClockEvidence }))
    return fail("guard_rejected", "设置提醒前请核对用户原话里的钟点。");
  return {
    ok: true,
    call: {
      toolName: "assistant.remember_todo",
      arguments: {
        ...notes,
        ...constraints,
        title: value.title.trim(),
        autoSchedule: typeof value.autoSchedule === "boolean" ? value.autoSchedule : false,
        ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
        ...(isSchedulePreferredWindow(value.preferredWindow) ? { preferredWindow: value.preferredWindow } : {}),
        ...(isNonEmptyString(value.startTime) && isValidTime(value.startTime) ? { startTime: value.startTime } : {}),
        ...(recurrence ? { recurrence } : {}),
        ...(reminderAt ? { reminderAt } : {}),
        ...(value.reminderAtStart === true ? { reminderAtStart: true } : {}),
      },
    },
  };
}

function validateConfirmSchedule(value: Record<string, unknown>): ToolValidationResult {
  const allowedKeys = new Set(["confirmed", "optionNumber", "itemChanges"]);
  const unexpectedKey = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpectedKey) return fail("guard_rejected", "排程确认只能选择或修改当前推荐位，不能指定事件 ID。");
  if (typeof value.confirmed !== "boolean") return fail("invalid_arguments", "排程确认需要 confirmed 布尔值。");
  if (value.optionNumber !== undefined && (!Number.isInteger(value.optionNumber) || Number(value.optionNumber) <= 0)) {
    return fail("invalid_arguments", "optionNumber 只能是从 1 开始的整数。");
  }
  if (!value.confirmed && (value.optionNumber !== undefined || value.itemChanges !== undefined)) {
    return fail("invalid_arguments", "取消排程时不能指定推荐位或修改项。");
  }

  const itemChanges = normalizeScheduleItemChanges(value.itemChanges);
  if (!itemChanges.ok) return itemChanges;

  return {
    ok: true,
    call: {
      toolName: "calendar.confirm_schedule",
      arguments: {
        confirmed: value.confirmed,
        ...(value.optionNumber !== undefined ? { optionNumber: Number(value.optionNumber) } : {}),
        ...(itemChanges.data.length > 0 ? { itemChanges: itemChanges.data } : {}),
      },
    },
  };
}

function validateDeleteEvent(value: Record<string, unknown>): ToolValidationResult {
  if(Object.keys(value).some(key=>!["target","confirmed"].includes(key))||value.confirmed!==undefined&&typeof value.confirmed!=="boolean")return fail("invalid_arguments","单项删除只接受target及布尔confirmed，不能夹带批量执行条件。");
  if (!isRecord(value.target)) return fail("missing_arguments", "删除日程需要 target。");

  const target = normalizeTarget(value.target);
  if (!target) return fail("guard_rejected", "删除日程需要本地引用，或结构化的日期、时间段、标题查询，不能全删或按自由文本删除。");

  return { ok: true, call: { toolName: "calendar.delete_event", arguments: { target,...(typeof value.confirmed==="boolean"?{confirmed:value.confirmed}:{}) } } };
}

function validateDeleteEvents(value: Record<string, unknown>): ToolValidationResult {
  if(Object.keys(value).some(key=>key!=="query"))return fail("invalid_arguments","批量删除必须先建立清单等待确认，不能直接执行。");
  if (!isRecord(value.query)) return fail("missing_arguments", "批量删除需要 query。");
  const query = normalizeDateQuery(value.query);
  if (!query) return fail("missing_arguments", "批量删除需要明确 date 或 range，不能按自由文本删除。");

  return { ok: true, call: { toolName: "calendar.delete_events", arguments: { query } } };
}

function validateConfirmDelete(value: Record<string, unknown>): ToolValidationResult {
  const allowedKeys = new Set(["confirmed", "itemNumbers"]);
  const unexpectedKey = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpectedKey) {
    return fail("guard_rejected", "删除确认只能引用当前待删除列表，不能指定新的事件 ID。");
  }
  if (typeof value.confirmed !== "boolean") {
    return fail("invalid_arguments", "删除确认需要 confirmed 布尔值。");
  }
  if (value.itemNumbers !== undefined) {
    if (!value.confirmed) return fail("invalid_arguments", "取消删除时不能指定条目序号。");
    if (!Array.isArray(value.itemNumbers) || value.itemNumbers.length === 0) {
      return fail("invalid_arguments", "删除条目选择需要 itemNumbers 数组。");
    }
    const itemNumbers = [...new Set(value.itemNumbers)];
    if (!itemNumbers.every((item) => Number.isInteger(item) && Number(item) > 0)) {
      return fail("invalid_arguments", "itemNumbers 只能包含从 1 开始的整数。");
    }
    return { ok: true, call: { toolName: "calendar.confirm_delete", arguments: { confirmed: true, itemNumbers: itemNumbers.map(Number) } } };
  }

  return { ok: true, call: { toolName: "calendar.confirm_delete", arguments: { confirmed: value.confirmed } } };
}

function validateConfirmCreate(value: Record<string, unknown>): ToolValidationResult {
  const allowedKeys = new Set(["confirmed", "optionNumber", "confirmationRef"]);
  const unexpectedKey = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpectedKey) {
    return fail("guard_rejected", "创建确认只能使用当前待创建状态，不能指定新的事件。");
  }
  if (typeof value.confirmed !== "boolean") {
    return fail("invalid_arguments", "创建确认需要 confirmed 布尔值。");
  }

  const { confirmed, optionNumber, confirmationRef } = value;
  if (optionNumber !== undefined && (!confirmed || optionNumber !== 1 && optionNumber !== 2))
    return fail("invalid_arguments", "只可确认第 1 或第 2 个已展示空档。");
  if (confirmationRef !== undefined && (typeof confirmationRef !== "string" || !/^confirm:[a-f0-9]{24}$/.test(confirmationRef)))
    return fail("invalid_arguments", "确认引用无效。");
  return { ok: true, call: { toolName: "calendar.confirm_create", arguments: { confirmed,
    ...(optionNumber !== undefined ? { optionNumber } : {}),
    ...(confirmationRef ? { confirmationRef } : {}),
  } } };
}

function validateDailyBriefing(value: Record<string, unknown>): ToolValidationResult {
  if (value.briefingType !== "morning" && value.briefingType !== "evening") {
    return fail("invalid_arguments", "briefingType 只能是 morning 或 evening。");
  }
  if (value.date !== undefined && (!isNonEmptyString(value.date) || !isValidDate(value.date))) {
    return fail("invalid_arguments", "日报需要合法 date。");
  }

  return {
    ok: true,
    call: {
      toolName: "calendar.daily_briefing",
      arguments: {
        briefingType: value.briefingType,
        ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
      },
    },
  };
}

function validateSettingsSummary(value: Record<string, unknown>): ToolValidationResult {
  if (!isBusinessSettingsTopic(value.topic)) return scopeDeclineCall();

  return {
    ok: true,
    call: {
      toolName: "assistant.settings_summary",
      arguments: {
        topic: value.topic,
      },
    },
  };
}

function validateClarify(value: Record<string, unknown>,options:ToolValidationOptions={}): ToolValidationResult {
  if(value.responseMode!==undefined&&!validClarificationMode(value.responseMode))return fail("invalid_arguments","草案回复方式无效，尚未执行。");
  if(value.resolution!==undefined){const resolution=normalizeBusinessResolution(value.resolution);if(!resolution||value.createDraft!==undefined)return fail("invalid_arguments","日程选择条件无效，尚未修改。");return {ok:true,call:{toolName:"assistant.clarify",arguments:{question:"请核对日程选择。",missing:[resolution.kind==="target"?"target":"timeAdjustment"],resolution}}};}
  const missing = normalizeBusinessMissing(value.missing);
  if (!missing) return scopeDeclineCall();

  let createDraft: ClarifyEventDraft = {};
  try { if(isRecord(value.createDraft)) createDraft=resolveClarifyDraft({}, {...normalizeEventDraft(value.createDraft),...unqualifiedDraftFields(value.createDraft,missing),...(value.createDraft.durationMinutes!==undefined?{durationMinutes:value.createDraft.durationMinutes}:{})}); } catch { return fail("invalid_arguments","待补草案的用时或起止时间无效，尚未执行。"); }
  if(createDraft.unqualifiedStartTime&&options.sourceText!==undefined&&!hasStartTimeEvidence({startTime:createDraft.unqualifiedStartTime,startTimeEvidence:createDraft.startTimeEvidence},options.sourceText,{allowAmbiguousPeriod:true}))return fail('guard_rejected','未定时段的钟点需要本事项原文证据，尚未执行。');
  return {
    ok: true,
    call: {
      toolName: "assistant.clarify",
      arguments: {
        question: businessQuestionForMissing(missing),
        missing,
        ...(validClarificationMode(value.responseMode)?{responseMode:value.responseMode}:{}),
        ...(Object.keys(createDraft).length > 0 ? { createDraft } : {}),
      },
    },
  };
}

function normalizeTarget(value: Record<string, unknown>): ToolTargetReference | null {
  if (value.kind === "last_event") return { kind: "last_event" };
  if (value.kind === "briefing_item" && Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0) {
    return { kind: "briefing_item", itemNumber: Number(value.itemNumber) };
  }
  if (value.kind === "recent_event_item" && Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0) {
    return { kind: "recent_event_item", itemNumber: Number(value.itemNumber) };
  }
  if (value.kind === "event_query") return normalizeEventQueryTarget(value);

  return null;
}

function normalizeEventQueryTarget(value: Record<string, unknown>): EventQueryReference | null {
  const selection=normalizeEventTargetSelection(value);if(!selection)return null;
  const target: EventQueryReference = { kind: "event_query",...selection };
  if (isNonEmptyString(value.date)) {
    if (!isValidDate(value.date)) return null;
    target.date = value.date;
  }
  if (isRecord(value.range)) {
    if (!isNonEmptyString(value.range.startDate) || !isNonEmptyString(value.range.endDate)) return null;
    if (!isValidDate(value.range.startDate) || !isValidDate(value.range.endDate)) return null;
    target.range = { startDate: value.range.startDate, endDate: value.range.endDate };
  }
  if (value.timeWindow === "morning" || value.timeWindow === "afternoon" || value.timeWindow === "evening") {
    target.timeWindow = value.timeWindow;
  }
  if (isNonEmptyString(value.title)) target.title = value.title.trim();

  const hasDateScope = Boolean(target.date || target.range);
  const hasTargetSignal = Boolean(target.title || target.startTime || target.timeWindow || target.location || target.timeOrder);
  if (!hasTargetSignal) return null;
  if (!hasDateScope && !target.title) return null;
  return target;
}

function normalizeTodoTarget(value: Record<string, unknown>): ToolTodoTarget | null {
  const target: ToolTodoTarget = {
    ...(isNonEmptyString(value.seedId) ? { seedId: value.seedId } : {}),
    ...(Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0 ? { itemNumber: Number(value.itemNumber) } : {}),
    ...normalizeItemNumbersField(value.itemNumbers),
    ...(isNonEmptyString(value.title) ? { title: value.title.trim() } : {}),
    ...(isTodoTargetGroup(value.group) ? { group: value.group } : {}),
  };
  return Object.keys(target).length > 0 ? target : null;
}

function isTodoTargetGroup(value: unknown): value is NonNullable<ToolTodoTarget["group"]> {
  return value === "pending_schedule" || value === "pending_reminder" || value === "pending_todo" || value === "all";
}

function normalizeItemNumbersField(value: unknown): { itemNumbers?: number[] } {
  if (!Array.isArray(value)) return {};
  const itemNumbers = [...new Set(value.filter((item): item is number => Number.isInteger(item) && item > 0))];
  return itemNumbers.length > 0 ? { itemNumbers } : {};
}

function normalizeTodoPatch(value: Record<string, unknown>): ToolTodoPatch | null {
  const notes=normalizeTodoNotes(value);if(!notes)return null;
  const constraints=normalizeTodoConstraints(value,true);if(!constraints)return null;
  if (value.targetDate !== undefined && (!isNonEmptyString(value.targetDate) || !isValidDate(value.targetDate))) {
    return null;
  }
  const reminderAt = normalizeTodoReminderAt(value.reminderAt);
  if (value.reminderAt !== undefined && (!reminderAt || value.clearReminder === true)) return null;
  const patch: ToolTodoPatch = {
    ...notes,
    ...constraints,
    ...(isNonEmptyString(value.title) ? { title: value.title.trim() } : {}),
    ...(isNonEmptyString(value.targetDate) ? { targetDate: value.targetDate } : {}),
    ...(reminderAt ? { reminderAt } : {}),
    ...(value.clearReminder === true ? { clearReminder: true } : {}),
  };
  return Object.keys(patch).length > 0 ? patch : null;
}

// 统一生成无自定义文字的拒绝工具，旧管理主题也不进入重试。
function scopeDeclineCall(): ToolValidationResult {
  return { ok: true, call: { toolName: "assistant.scope_decline", arguments: {} } };
}

function normalizeDateQuery(value: Record<string, unknown>): ToolDeleteEventsQuery | null {
  if (isNonEmptyString(value.date)) {
    if (!isValidDate(value.date)) return null;
    return { date: value.date };
  }

  if (isRecord(value.range)) {
    if (!isNonEmptyString(value.range.startDate) || !isNonEmptyString(value.range.endDate)) return null;
    if (!isValidDate(value.range.startDate) || !isValidDate(value.range.endDate)) return null;
    return { range: { startDate: value.range.startDate, endDate: value.range.endDate } };
  }

  return null;
}

function normalizeEventDraft(value: Record<string, unknown>): Partial<EventDraft> {
  const draft: Partial<EventDraft> = {};
  if (isNonEmptyString(value.title)) draft.title = value.title;
  if (isNonEmptyString(value.date)) draft.date = value.date;
  if (isNonEmptyString(value.startTime)) draft.startTime = value.startTime;
  if (isNonEmptyString(value.endTime)) draft.endTime = value.endTime;
  if (isNonEmptyString(value.endDate)) draft.endDate = value.endDate;
  if (typeof value.location === "string" && value.location.length<=2000) draft.location = value.location;
  if (typeof value.notes === "string" && value.notes.length<=2000) draft.notes = value.notes;
  const reminderMinutes = normalizeReminderMinutes(value.reminderMinutes);
  if (reminderMinutes !== undefined) draft.reminderMinutes = reminderMinutes;
  if (value.reminderAtStart === true) draft.reminderAtStart = true;
  if (Array.isArray(value.sourceIds)) draft.sourceIds = value.sourceIds.filter(isNonEmptyString);
  return draft;
}


function hasSourceIds(value: Record<string, unknown>): boolean {
  return Array.isArray(value.sourceIds) && value.sourceIds.some(isNonEmptyString);
}


function normalizeScheduleItemChanges(value: unknown): { ok: true; data: ToolScheduleItemChange[] } | ToolValidationFailure {
  if (value === undefined) return { ok: true, data: [] };
  if (!Array.isArray(value)) return fail("invalid_arguments", "itemChanges 需要数组。");
  const changes: ToolScheduleItemChange[] = [];
  for (const item of value) {
    if (!isRecord(item)) return fail("invalid_arguments", "itemChanges 每一项都必须是对象。");
    const bounds=normalizeTimeBounds(item,true);if(!bounds)return fail("invalid_arguments","事项可安排时间窗口无效。");
    const excluded=normalizeExcludedWindowFields(item);if(!excluded)return fail('invalid_arguments','排程禁排时段或暂拟标记无效。');
    const invalid = invalidEventDateTime(item, ["date", "startTime"]);
    if (invalid) return fail("invalid_arguments", `参数格式不合法：${invalid}`);
    const reminderMinutes = normalizeReminderMinutes(item.reminderMinutes);
    const change: ToolScheduleItemChange = {
      ...excluded,
      ...bounds,
      ...(Number.isInteger(item.itemNumber) && Number(item.itemNumber) > 0 ? { itemNumber: Number(item.itemNumber) } : {}),
      ...(isNonEmptyString(item.date) ? { date: item.date } : {}),
      ...(isNonEmptyString(item.startTime) ? { startTime: item.startTime } : {}),
      ...(isNonEmptyString(item.title) ? { title: item.title } : {}),
      ...(isNonEmptyString(item.location) ? { location: item.location } : {}),
      ...(reminderMinutes !== undefined ? { reminderMinutes } : {}),
      ...(typeof item.notes === "string" ? { notes: item.notes } : {}),
    };
    if (Object.keys(change).length === 0) return fail("invalid_arguments", "itemChanges 没有可执行的修改内容。");
    changes.push(change);
  }
  return { ok: true, data: changes };
}

function normalizeReminderMinutes(value: unknown): number | number[] | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (!Array.isArray(value)) return undefined;
  const positives = [...new Set(value.filter((item): item is number => Number.isInteger(item) && item > 0))].sort((a, b) => b - a).slice(0, 3);
  if (positives.length > 0) return positives;
  return value.some((item) => item === 0) ? 0 : undefined;
}

function hasExecutablePatch(value: EventUpdatePatch): boolean {
  return (
    isNonEmptyString(value.title) ||
    isNonEmptyString(value.date) ||
    isNonEmptyString(value.endDate) ||
    isNonEmptyString(value.startTime) ||
    isNonEmptyString(value.endTime) ||
    typeof value.location === "string" ||
    typeof value.notes === "string" ||
    typeof value.appendNotes === "string" ||
    value.reminderAtStart === true ||
    typeof value.reminderMinutes === "number" ||
    (Array.isArray(value.reminderMinutes) && value.reminderMinutes.some((item) => typeof item === "number"))
  );
}

function invalidEventDateTime(value: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    if (key.toLowerCase().includes("date") && isNonEmptyString(value[key]) && !isValidDate(value[key])) return key;
    if (key.toLowerCase().includes("time") && isNonEmptyString(value[key]) && !isValidTime(value[key])) return key;
  }

  return null;
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isValidTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return false;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? 0 : Number(match[3]);

  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function fail(reason: ToolValidationFailureReason, message: string): ToolValidationFailure {
  return { ok: false, reason, message };
}

// 组合动作逐个经过同一工具校验；拒绝递归、隐式确认和扩大直接创建容量。
function validateComposedTurn(value: Record<string, unknown>, options: ToolValidationOptions): ToolValidationResult {
  if (Object.keys(value).some(k => k !== 'steps') || !Array.isArray(value.steps) || !value.steps.length || value.steps.length > 4)
    return fail('invalid_arguments', '同一轮最多处理四项明确业务要求。');
  const actions: import('../contract/index.js').CalendarAction[] = [];
  let clarifying = false;
  for (const step of value.steps) {
    if (!isRecord(step) || !COMPOSABLE_TOOL_NAMES.includes(String(step.toolName)))
      return fail('guard_rejected', '这个操作需要走单独的核对流程。');
    if (step.toolName === 'assistant.clarify') clarifying = true;
    else if (clarifying) return fail('guard_rejected', '待补事项需要连续放在本轮末尾，追问之后不能再执行其他操作。');
    const meta = getPreparedToolMetadata(step);
    const evidence = meta ? { ...options, sourceText: meta.sourceText, bareClockEvidence: meta.bareClockEvidence } : options;
    const result = validateToolCall(step, evidence);
    if (!result.ok) return result;
    if (step.toolName === 'calendar.update_event') {
      // 先检查原始字段，避免下层归一化丢弃未知参数后误接受改期。
      const args = step.arguments;
      const target = result.call.toolName === 'calendar.update_event' ? result.call.arguments.target : undefined;
      if (!target || !isRecord(args) || !isRecord(args.target) ||
          Object.keys(args.target).some(key => !Object.hasOwn(target, key)) ||
          Object.keys(args).some(key => key !== 'target' && key !== 'patch') ||
          !isRecord(args.patch) || Object.keys(args.patch).some(key => !['date','startTime','startTimeEvidence'].includes(key)))
        return fail('guard_rejected', '组合里只能调整单场的日期或开始时间。');
      if (args.patch.startTime !== undefined && (!evidence.sourceText ||
          !hasStartTimeEvidence(args.patch, evidence.sourceText, { bareClockEvidence: evidence.bareClockEvidence })))
        return fail('guard_rejected', '改期需要在 patch.startTimeEvidence 里保留原话中的新钟点。');
    }
    const action = toolCallToCalendarAction(result.call);
    if (meta) setPreparedToolMetadata(action, meta);
    if (!COMPOSABLE_ACTIONS.has(action.type)) return fail('guard_rejected', '组合要求含不可执行步骤。');
    actions.push(action);
  }
  if (!validComposedReschedule(actions))
    return fail('guard_rejected', '组合改期只支持先调整一场，再记待办、提醒或追问缺失信息。');
  const checked = normalizeDialogueActionForTools(actions);
  return checked ? { ok: true, call: { toolName: 'assistant.compose_turn', arguments: { actions: checked } } }
    : fail('guard_rejected', '组合要求重复或超过创建数量，尚未执行。');
}
// 聚合校验不改变已验证动作；避免同一事项被两步重复提交。
function normalizeDialogueActionForTools(actions:import('../contract/index.js').CalendarAction[]){let count=0;const seen=new Set<string>();for(const action of actions){const events=action.type==='create_events'?action.events:action.type==='create_event'||action.type==='create_recurring_event'?[action.event]:[];count+=events.length;if(count>5)return null;for(const event of events){const key=JSON.stringify([event.title,event.date,event.startTime]);if(seen.has(key))return null;seen.add(key);}}return actions;}
