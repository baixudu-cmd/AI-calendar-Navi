import { CALENDAR_RUNTIME_PROFILE } from "../config/clock-policy.js";
import { normalizeDurationTool, type DurationSelector } from "./duration-tool.js";
import { validAppendNotesPatch, updatePatchNotes } from "./update-notes.js";
import { normalizeSharedAvailability, type SharedAvailability } from "../scheduler/range-planner.js";
import {validClarificationMode,type ClarificationMode} from "./clarification-mode.js";
import {normalizeTimeBounds} from '../scheduler/time-bounds.js';
import {normalizeExcludedWindowFields,type ExcludedWindow} from '../scheduler/excluded-windows.js';
import {normalizeMemoryAction,type MemoryAction} from '../confirmed-memory/contracts.js';
import {normalizeEventTargetSelection} from './event-target.js';
// 业务动作合同：校验工具适配后的内部动作，缺少必要信息时转为追问，不执行工具。

import {normalizeBusinessResolution,normalizeTimeAdjustment,type BusinessResolution,type ContextEventReference,type TimeAdjustment} from "../state/business-resolution.js";
import {resolveClarifyDraft,hasValidClarifyParameterShape,unqualifiedDraftFields,validClarifyWindow,type ClarifyEventDraft} from "./clarify-draft.js";
export type {ClarifyEventDraft} from "./clarify-draft.js";
import {normalizeDialogueAction,normalizeDialogueQuery,type DialogueAction} from "../dialogue/contracts.js";
import {normalizeTodoConstraints,type TodoConstraints} from "./todo-constraints.js";
import {normalizeTodoNotes} from "./todo-notes.js";
import { normalizeTodoReminderAt } from "./todo-reminder.js";
import { normalizeImagePreviewConfirmation, type ImagePreviewConfirmation } from "./image-confirmation.js";
import {normalizeRangeAction,type RangePlanningAction,type RangeConfirmAction} from "./range-plan.js";
import { hasValidEventParameterShape } from "./event-parameters.js";
import { businessQuestionForMissing, isBusinessSettingsTopic, normalizeBusinessMissing } from "../business-scope/index.js";

import { normalizeRecurrenceRule, type RecurrenceRuleDraft } from "./recurrence.js";

export type EventDraft = {
  title: string;
  date: string;
  startTime: string;
  endTime?: string;
  endDate?: string;
  location?: string;
  reminderMinutes?: number | number[];
  reminderAtStart?: boolean;
  recurrence?: RecurrenceRuleDraft;
  sourceIds?: string[];
  notes?: string;
};

export type { RecurrenceRuleDraft, RecurrenceWeekday } from "./recurrence.js";

export type UpdateEventReference = EventReference | ContextEventReference;
export type EventReference =
  | { kind: "last_event"; eventId: string }
  | { kind: "briefing_item"; itemNumber: number }
  | { kind: "recent_event_item"; itemNumber: number }
  | EventQueryReference;

export type EventQuery = { date: string } | { range: { startDate: string; endDate: string } };
export type EventQueryReference = {
  kind: "event_query";
  location?: string;
  timeOrder?: "earliest" | "latest";
  date?: string;
  range?: { startDate: string; endDate: string };
  startTime?: string;
  timeWindow?: "morning" | "afternoon" | "evening";
  title?: string;
};
export type ScheduleItemDraft = {
  preferredStartTime?:string;
  preferredEndTime?:string|null;
  excludedWindows?: ExcludedWindow[];
  excludedWindowsEstimated?: boolean;
  title?: string;
  target?: TodoTarget;
  sourceIds?: string[];
  durationMinutes?: number;
  durationEstimated?: boolean;
  location?: string;
  reminderMinutes?: number | number[];
  notes?: string;
};
export type ScheduleItemChange = {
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
export type TodoTarget = {
  seedId?: string;
  itemNumber?: number;
  itemNumbers?: number[];
  title?: string;
  group?: TodoTargetGroup;
};
export type TodoTargetGroup = "pending_schedule" | "pending_reminder" | "pending_todo" | "all";
export type TodoPatch = Omit<TodoConstraints,"deadline"> & {
  notes?: string;
  deadline?:string|null;
  preferredWindow?:"morning"|"afternoon"|"evening"|null;
  title?: string;
  targetDate?: string;
  reminderAt?: string;
  clearReminder?: boolean;
};
export type SchedulePreferredWindow = "morning" | "afternoon" | "evening" | "later";
export type ScheduleContextRef = "pending_schedule";
export type SettingsSummaryTopic = "all" | "reminder" | "calendar" | "model" | "memory" | "runtime";
export type CreateClarification = {
  question: string;
  missing: Array<"date" | "startTime">;
  createDraft: ClarifyEventDraft & { title: string };
};


// 追加备注是修改意图，日历连接器只接收核对后的备注正文。
export type EventUpdatePatch = Partial<EventDraft> & { appendNotes?: string };

export type DirectUpdateAndCreateEventsAction = {
  type: "update_and_create_events";
  updates: Array<{ target: UpdateEventReference; patch: EventUpdatePatch; adjustment?: TimeAdjustment }>;
  events: EventDraft[];
};

export type RecoverUpdateAndCreateEventsAction = {
  type: "update_and_create_events";
  recoveryId: string;
  target?: UpdateEventReference;
};

export type AvailabilityMessageArguments = {
  dates: string[];
  preferredWindow?: Exclude<SchedulePreferredWindow, 'later'>;
  startTime?: string;
  endTime?: string;
  durationMinutes?: number;
};

export type CalendarAction =
  | MemoryAction
  | DialogueAction
  | RangePlanningAction
  | RangeConfirmAction
  | { type: "create_event"; event: EventDraft }
  | { type: "create_recurring_event"; event: EventDraft & { recurrence: RecurrenceRuleDraft } }
  | { type: "create_events"; events: EventDraft[] }
  | ({ type: "confirm_image_preview" } & ImagePreviewConfirmation)
  | { type: "create_and_clarify"; events: EventDraft[]; clarification: CreateClarification }
  | {
      type: "create_and_propose_schedule";
      events: EventDraft[];
      date?: string;
      items: ScheduleItemDraft[];
      preferredStartTime?: string;
      preferredEndTime?: string|null;
      preferredWindow?: SchedulePreferredWindow;
      optionCount?: number;
    }
  | { type: "list_events"; date?: string; range?: { startDate: string; endDate: string }; forDecision?: boolean }
  | ({ type: "draft_availability_message" } & AvailabilityMessageArguments)
  | { type: "analyze_schedule"; date?: string; range?: { startDate: string; endDate: string } }
  | { type: "update_event"; target: UpdateEventReference; patch: EventUpdatePatch; adjustment?:TimeAdjustment }
  | DirectUpdateAndCreateEventsAction
  | RecoverUpdateAndCreateEventsAction
  | { type: "calendar_duration_selection"; selector: DurationSelector }
  | { type: "calendar_copy_event" }
  | { type: "calendar_reuse_event_slot" }
  | ({ type: "compare_availability" } & SharedAvailability)
  | {
      type: "propose_schedule";
      date?: string;
      items: ScheduleItemDraft[];
      autoCreate?: boolean;
      preferredStartTime?: string;
      preferredEndTime?: string|null;
      preferredWindow?: SchedulePreferredWindow;
      optionCount?: number;
      contextRef?: ScheduleContextRef;
    }
  | { type: "confirm_schedule"; confirmed: boolean; optionNumber?: number; itemChanges?: ScheduleItemChange[] }
  | {
      type: "remember_todo";
      notes?: string;
      durationMinutes?:number;durationEstimated?:boolean;priority?:1|2|3;deadline?:string;splitAllowed?:boolean;minBlockMinutes?:number;
      title: string;
      autoSchedule?: boolean;
      date?: string;
      preferredWindow?: SchedulePreferredWindow;
      startTime?: string;
      recurrence?: RecurrenceRuleDraft;
      reminderAt?: string;
      reminderAtStart?: boolean;
    }
  | { type: "manage_todos"; operation: "list"; limit?: number }
  | { type: "manage_todos"; operation: "list_shelved"; limit?: number }
  | { type: "manage_todos"; operation: "complete" | "delete" | "shelve" | "restore"; target: TodoTarget }
  | { type: "manage_todos"; operation: "update"; target: TodoTarget; patch: TodoPatch }
  | { type: "request_delete_event"; target: EventReference; confirmed?:boolean }
  | { type: "request_delete_events"; query: EventQuery }
  | { type: "snooze_reminder"; minutes: number; evidence: string }
  | { type: "undo_calendar_write" }
  | { type: "confirm_delete"; confirmed: boolean; itemNumbers?: number[] }
  | { type: "confirm_create"; confirmed: boolean; optionNumber?: 1 | 2; confirmationRef?: string }
  | { type: "daily_briefing"; briefingType: "morning" | "evening"; date?: string }
  | { type: "scope_decline" }
  | { type: "settings_summary"; topic?: SettingsSummaryTopic }
  | { type: "status_overview" }
  | { type: "dismiss_context" }
  | { type: "clarify"; question: string; missing: string[]; responseMode?:ClarificationMode; createDraft?: ClarifyEventDraft; resolution?:BusinessResolution };

export type ContractResult =
  | { ok: true; action: CalendarAction }
  | { ok: false; reason: "malformed_decision" | "unknown_action"; message: string };

const ALLOWED_ACTIONS = new Set([
  "scope_decline",
  "create_event",
  "list_events",
  "update_event",
  "daily_briefing",
  "clarify",
]);

// 快速判断模型动作是否属于 v1 合同。
export function validateAction(value: unknown): { known: boolean; action?: string } {
  if (!isRecord(value) || typeof value.action !== "string") return { known: false };
  return { known: ALLOWED_ACTIONS.has(value.action), action: value.action };
}

// 归一化模型输出；这里只校验合同，不执行任何工具。
export function normalizeDecision(value: unknown): ContractResult {
  if (isRecord(value) && typeof value.type === "string") {
    const internalAction = normalizeInternalCalendarAction(value);
    if (internalAction) return internalAction;
  }

  if (!isRecord(value) || typeof value.action !== "string") {
    return {
      ok: false,
      reason: "malformed_decision",
      message: "模型输出不是可识别的动作。",
    };
  }

  if (!ALLOWED_ACTIONS.has(value.action)) {
    if (value.action === "__tool_schema_rejected__") {
      return {
        ok: false,
        reason: "unknown_action",
        message: "我没能准确整理这些日程，本次没有写入日历。请核对每场会面的时间和地点后重新提交。",
      };
    }
    return {
      ok: false,
      reason: "unknown_action",
      message: `不支持的动作：${value.action}`,
    };
  }

  switch (value.action) {
    case "scope_decline":
      return { ok: true, action: { type: "scope_decline" } };
    case "create_event":
      return normalizeCreateEvent(value);
    case "list_events":
      return normalizeListEvents(value);
    case "update_event":
      return normalizeUpdateEvent(value);
    case "daily_briefing":
      return normalizeDailyBriefing(value);
    case "clarify":
      return normalizeClarify(value);
    default:
      return {
        ok: false,
        reason: "unknown_action",
        message: "不支持的动作。",
      };
  }
}

function normalizeInternalCalendarAction(value: Record<string, unknown>): ContractResult | null {
  switch (value.type) {
    case 'calendar_duration_selection': {
      const selector = Object.keys(value).length === 2 && normalizeDurationTool(value.selector);
      return selector
        ? { ok: true, action: { type: value.type, selector } }
        : { ok: false, reason: 'malformed_decision', message: '比较条件没有核实，请检查日期和筛选条件。' };
    }
    case 'calendar_reuse_event_slot':
    case 'calendar_copy_event':
      return Object.keys(value).length === 1
        ? { ok: true, action: value.type === "calendar_copy_event" ? { type: value.type } : { type: value.type } }
        : { ok: false, reason: 'malformed_decision', message: '请核对用户指定的原日程，不能夹带额外操作。' };
    case "compare_availability": {
      const availability = normalizeSharedAvailability(value);
      return availability
        ? { ok: true, action: { type: "compare_availability", ...availability } }
        : { ok: false, reason: "malformed_decision", message: "这份忙闲表的日期或时段还需要核对。" };
    }
    case 'draft_availability_message': {
      const { type, ...fields } = value;
      const query = normalizeAvailabilityMessage(fields);
      return query ? { ok: true, action: { type: 'draft_availability_message', ...query } }
        : { ok: false, reason: 'malformed_decision', message: '请核对要查哪几天，以及要留多久。' };
    }
    case 'manage_memory':case 'confirm_memory':{const action=normalizeMemoryAction(value.type,value);return action?{ok:true,action}:{ok:false,reason:'malformed_decision',message:'记忆参数不合法，尚未保存。'};}
    case "review_agenda":case "conversation_reply":case "compose_turn":return normalizeDialogueAction(value,normalizeDecision);
    case "plan_range":
    case "confirm_plan": {
      const result = normalizeRangeAction(value.type, value);
      return result.ok ? result : { ok: false, reason: "malformed_decision", message: result.message };
    }
    case "create_event":
      return normalizeCreateEvent({ action: "create_event", event: value.event });
    case "create_recurring_event":
      return normalizeInternalCreateRecurringEvent(value);
    case "create_events":
      return normalizeCreateEvents(value);
    case "create_and_propose_schedule":
      return normalizeInternalCreateAndProposeSchedule(value);
    case "create_and_clarify":
      return normalizeInternalCreateAndClarify(value);
    case "analyze_schedule": {
      const query = normalizeListEvents({ action: "list_events", date: value.date, range: value.range });
      return query.ok && query.action.type === "list_events" ? { ok: true, action: { ...query.action, type: "analyze_schedule" } } : query;
    }
    case "list_events":
      return normalizeListEvents({ action: "list_events", date: value.date, range: value.range, forDecision:value.forDecision });
    case "update_event":
      return normalizeInternalUpdateEvent(value);
    case "update_and_create_events":
      return normalizeInternalUpdateAndCreateEvents(value);
    case "propose_schedule":
      return normalizeInternalProposeSchedule(value);
    case "confirm_schedule":
      return normalizeInternalScheduleConfirmation(value);
    case "remember_todo":
      return normalizeInternalRememberTodo(value);
    case "manage_todos":
      return normalizeInternalManageTodos(value);
    case "daily_briefing":
      return normalizeDailyBriefing({ action: "daily_briefing", briefingType: value.briefingType, date: value.date });
    case "scope_decline":
      return { ok: true, action: { type: "scope_decline" } };
    case "settings_summary":
      return normalizeInternalSettingsSummary(value);
    case "status_overview":
      return { ok: true, action: { type: "status_overview" } };
    case "dismiss_context":
      return { ok: true, action: { type: "dismiss_context" } };
    case "request_delete_event":
      return normalizeInternalDeleteRequest(value);
    case "request_delete_events":
      return normalizeInternalDeleteEventsRequest(value);
    case "undo_calendar_write":
      return { ok: true, action: { type: "undo_calendar_write" } };
    case "snooze_reminder":
      return Object.keys(value).every(key => ['type','minutes','evidence'].includes(key)) &&
        typeof value.minutes === 'number' && Number.isSafeInteger(value.minutes) && typeof value.evidence === 'string'
        ? { ok: true, action: { type: 'snooze_reminder', minutes: value.minutes, evidence: value.evidence } }
        : { ok: false, reason: 'malformed_decision', message: '我还没核实隔多久再提醒。' };
    case "confirm_delete":
      return normalizeInternalDeleteConfirmation(value);
    case "confirm_create":
      return normalizeInternalCreateConfirmation(value);
    case "confirm_image_preview": {
      const { type: _type, ...fields } = value;
      const confirmation = normalizeImagePreviewConfirmation(fields);
      return confirmation
        ? { ok: true, action: { type: "confirm_image_preview", ...confirmation } }
        : { ok: false, reason: "malformed_decision", message: "我还没核对清楚截图里的场次或时间。请说一下要加哪几场。" };
    }
    case "clarify":
      return normalizeClarify({ action: "clarify", question: value.question, missing: value.missing, createDraft: value.createDraft, responseMode:value.responseMode, resolution:value.resolution });
    default:
      return null;
  }
}

function normalizeInternalSettingsSummary(value: Record<string, unknown>): ContractResult {
  if (!isBusinessSettingsTopic(value.topic)) return { ok: true, action: { type: "scope_decline" } };
  return {
    ok: true,
    action: {
      type: "settings_summary",
      topic: value.topic,
    },
  };
}

function normalizeInternalManageTodos(value: Record<string, unknown>): ContractResult {
  if (value.operation !== "list" && value.operation !== "list_shelved" && value.operation !== "complete" && value.operation !== "delete" && value.operation !== "shelve" && value.operation !== "restore" && value.operation !== "update") {
    return clarify(["operation"]);
  }
  if (value.operation === "list" || value.operation === "list_shelved") {
    return {
      ok: true,
      action: {
        type: "manage_todos",
        operation: value.operation,
        ...(Number.isInteger(value.limit) && Number(value.limit) > 0 ? { limit: Number(value.limit) } : {}),
      },
    };
  }

  if (!isRecord(value.target)) return clarify(["target"]);
  const target = normalizeTodoTarget(value.target);
  if (!target) return clarify(["target"]);
  if (value.operation === "update") {
    if (!isRecord(value.patch)) return clarify(["patch"]);
    const patch = normalizeTodoPatch(value.patch);
    if (!patch) return clarify(["patch"]);
    return { ok: true, action: { type: "manage_todos", operation: "update", target, patch } };
  }

  return { ok: true, action: { type: "manage_todos", operation: value.operation, target } };
}

function normalizeCreateEvents(value: Record<string, unknown>): ContractResult {
  if (!Array.isArray(value.events) || value.events.length < 2 || value.events.length > 5) {
    return clarify(["events"]);
  }

  const events: EventDraft[] = [];
  for (const event of value.events) {
    const normalized = normalizeCreateEvent({ action: "create_event", event });
    if (!normalized.ok) return normalized;
    if (normalized.action.type !== "create_event") {
      if (normalized.action.type === "clarify") {
        return { ok: true, action: { type: "clarify", question: normalized.action.question, missing: normalized.action.missing } };
      }
      return clarify(["events"]);
    }
    events.push(normalized.action.event);
  }

  return { ok: true, action: { type: "create_events", events } };
}

function normalizeInternalCreateRecurringEvent(value: Record<string, unknown>): ContractResult {
  if (!isRecord(value.event)) return clarify(["title", "date", "startTime", "recurrence"]);
  const normalized = normalizeCreateEvent({ action: "create_event", event: value.event });
  if (!normalized.ok) return normalized;
  if (normalized.action.type !== "create_event") return clarify(["title", "date", "startTime"]);

  const recurrence = normalizeRecurrenceRule(value.event.recurrence, normalized.action.event.date);
  if (!recurrence) return clarify(["recurrence"]);

  return {
    ok: true,
    action: {
      type: "create_recurring_event",
      event: { ...normalized.action.event, recurrence },
    },
  };
}

// 保留创建合同校验，追问草稿不进入任何日历写入动作。
function normalizeInternalCreateAndClarify(value: Record<string, unknown>): ContractResult {
  if (Object.keys(value).some((key) => !["type", "events", "clarification"].includes(key))) return clarify(["clarification"]);
  if (!Array.isArray(value.events) || value.events.length < 1 || value.events.length > 5) return clarify(["events"]);
  const events: EventDraft[] = [];
  for (const event of value.events) {
    if (!isRecord(event) || !hasValidEventParameterShape(event)) return clarify(["events"]);
    const normalized = normalizeCreateEvent({ action: "create_event", event });
    if (!normalized.ok) return normalized;
    if (normalized.action.type !== "create_event") return clarify(["events"]);
    events.push(normalized.action.event);
  }
  const clarification = normalizeCreateClarification(value.clarification);
  if (!clarification) return clarify(["clarification"]);
  return { ok: true, action: { type: "create_and_clarify", events, clarification } };
}

// 只接受缺日期或开始时间的创建草稿；所缺字段必须真正留空。
export function normalizeCreateClarification(value: unknown): CreateClarification | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !["question", "missing", "createDraft"].includes(key))) return null;
  if (!isNonEmptyString(value.question) || !Array.isArray(value.missing) || value.missing.length < 1 || value.missing.length > 2) return null;
  if (!value.missing.every((key): key is "date" | "startTime" => key === "date" || key === "startTime")) return null;
  if (new Set(value.missing).size !== value.missing.length) return null;
  const draft = value.createDraft;
  if (!isRecord(draft) || !hasValidClarifyParameterShape(draft) || !isNonEmptyString(draft.title)) return null;
  for (const key of ["date", "startTime"] as const) {
    if (value.missing.includes(key) ? key in draft : !isNonEmptyString(draft[key])) return null;
  }
  if (value.missing.includes("startTime") && ("endTime" in draft || "startTimeEvidence" in draft)) return null;
  if (invalidEventDateTime(draft, ["date", "endDate", "startTime", "endTime"])) return null;
  try { return { question: businessQuestionForMissing(value.missing), missing: [...value.missing], createDraft: { ...resolveClarifyDraft({}, { ...normalizePatch(draft), ...(validClarifyWindow(draft.preferredWindow) ? { preferredWindow: draft.preferredWindow } : {}), ...(draft.durationMinutes !== undefined ? {durationMinutes:draft.durationMinutes}: {}) }), title: draft.title } }; } catch { return null; }
}

function normalizeInternalCreateAndProposeSchedule(value: Record<string, unknown>): ContractResult {
  if (!Array.isArray(value.events) || value.events.length < 1 || value.events.length > 5) {
    return clarify(["events"]);
  }

  const events: EventDraft[] = [];
  for (const event of value.events) {
    const normalized = normalizeCreateEvent({ action: "create_event", event });
    if (!normalized.ok) return normalized;
    if (normalized.action.type !== "create_event") return clarify(["events"]);
    events.push(normalized.action.event);
  }

  const schedule = normalizeInternalProposeSchedule(value);
  if (!schedule.ok) return schedule;
  if (schedule.action.type !== "propose_schedule" || schedule.action.items.length === 0) return clarify(["items"]);

  return {
    ok: true,
    action: {
      type: "create_and_propose_schedule",
      events,
      ...(schedule.action.date ? { date: schedule.action.date } : {}),
      items: schedule.action.items,
      ...(schedule.action.preferredStartTime ? { preferredStartTime: schedule.action.preferredStartTime } : {}),
      ...(schedule.action.preferredEndTime!==undefined?{preferredEndTime:schedule.action.preferredEndTime}:{}),
      ...(schedule.action.preferredWindow ? { preferredWindow: schedule.action.preferredWindow } : {}),
      ...(schedule.action.optionCount ? { optionCount: schedule.action.optionCount } : {}),
    },
  };
}

function normalizeInternalUpdateEvent(value: Record<string, unknown>): ContractResult {
  if (isRecord(value.patch) && !validAppendNotesPatch(value.patch)) return clarify(["patch"]);
  if(isRecord(value.patch)&&Object.entries(value.patch).some(([key,field])=>["location","notes"].includes(key)&&(typeof field!=="string"||field.length>2000)))return clarify(["patch"]);
  if (!isRecord(value.target)) return clarify(["target"]);
  const target = normalizeContextUpdateTarget(value.target)||normalizeInternalTarget(value.target);
  if (!target) return clarify(["target"]);
  if(value.adjustment!==undefined)return normalizeAdjustedUpdate(value,target);
  if (!isRecord(value.patch) || Object.keys(value.patch).length === 0) return clarify(["patch"]);
  const invalid = invalidEventDateTime(value.patch, ["date", "endDate", "startTime", "endTime"]);
  if (invalid) return clarify([invalid === "endDate" ? "date" : invalid]);
  const patch = updatePatchNotes(value.patch, normalizePatch(value.patch));
  if (!hasExecutablePatch(patch)) return clarify(["patch"]);

  return { ok: true, action: { type: "update_event", target, patch } };
}

function normalizeInternalUpdateAndCreateEvents(value: Record<string, unknown>): ContractResult {
  // 恢复动作只能引用原记录和消歧目标，不能夹带新的修改。
  if (value.recoveryId !== undefined) {
    if (CALENDAR_RUNTIME_PROFILE === "standalone") return clarify(["updates"]);
    if (typeof value.recoveryId !== "string" || !/^update-create:[a-f0-9-]{36}$/.test(value.recoveryId)
      || Object.keys(value).some(key => !["type", "recoveryId", "target"].includes(key))) {
      return { ok: false, reason: "malformed_decision", message: "组合续接编号无效，尚未执行。" };
    }
    const target = value.target === undefined ? undefined : normalizeInternalUpdateEvent({ target: value.target, patch: { location: "核对" } });
    if (target && !target.ok) return target;
    if (target?.ok && target.action.type !== "update_event") return clarify(["target"]);
    return { ok: true, action: { type: "update_and_create_events", recoveryId: value.recoveryId,
      ...(target?.ok && target.action.type === "update_event" ? { target: target.action.target } : {}) } };
  }
  if (value.target !== undefined) {
    return { ok: false, reason: "malformed_decision", message: "新组合不能夹带旧选择编号，尚未执行。" };
  }
  if (!Array.isArray(value.updates) || value.updates.length < 1 || value.updates.length > 5) return clarify(["updates"]);
  if (!Array.isArray(value.events) || value.events.length < 1 || value.events.length > 5) return clarify(["events"]);

  const updates: DirectUpdateAndCreateEventsAction["updates"] = [];
  for (const update of value.updates) {
    if (!isRecord(update)) return clarify(["updates"]);
    const normalized = normalizeInternalUpdateEvent(update);
    if (!normalized.ok) return normalized;
    if (normalized.action.type !== "update_event") return clarify(["updates"]);
    const { target, patch, adjustment } = normalized.action;
    if (CALENDAR_RUNTIME_PROFILE === "standalone" && (target.kind === "context_event" || adjustment)) return clarify(["updates"]);
    updates.push({ target, patch, ...(adjustment ? { adjustment } : {}) });
  }

  const events: EventDraft[] = [];
  for (const event of value.events) {
    const normalized = normalizeCreateEvent({ action: "create_event", event });
    if (!normalized.ok) return normalized;
    if (normalized.action.type !== "create_event") return clarify(["events"]);
    events.push(normalized.action.event);
  }

  return { ok: true, action: { type: "update_and_create_events", updates, events } };
}

function normalizeInternalProposeSchedule(value: Record<string, unknown>): ContractResult {
  const bounds=normalizeTimeBounds(value,true);if(!bounds)return clarify(["preferredWindow"]);
  if (value.date !== undefined && (!isNonEmptyString(value.date) || !isValidDate(value.date))) return clarify(["date"]);
  if (value.preferredStartTime !== undefined && (!isNonEmptyString(value.preferredStartTime) || !isValidTime(value.preferredStartTime))) {
    return clarify(["preferredStartTime"]);
  }
  if (value.preferredWindow !== undefined && !isSchedulePreferredWindow(value.preferredWindow)) return clarify(["preferredWindow"]);
  if (value.optionCount !== undefined && (!Number.isInteger(value.optionCount) || Number(value.optionCount) < 1 || Number(value.optionCount) > 5)) {
    return clarify(["optionCount"]);
  }
  if (value.contextRef !== undefined && !isScheduleContextRef(value.contextRef)) return clarify(["contextRef"]);
  if (value.items !== undefined && (!Array.isArray(value.items) || value.items.length > 5)) return clarify(["items"]);
  const items: ScheduleItemDraft[] = [];
  for (const item of Array.isArray(value.items) ? value.items : []) {
    if (!isRecord(item)) return clarify(["items"]);
    if(item.durationEstimated!==undefined&&typeof item.durationEstimated!=='boolean')return clarify(['items']);
    const itemBounds=normalizeTimeBounds(item,true);if(!itemBounds)return clarify(["items"]);
    const excluded=normalizeExcludedWindowFields(item);if(!excluded)return clarify(['items']);
    const target = isRecord(item.target) ? normalizeTodoTarget(item.target) : null;
    if (item.target !== undefined && !target) return clarify(["items"]);
    if (!isNonEmptyString(item.title) && !target) return clarify(["items"]);
    items.push({
      ...excluded,
      ...itemBounds,
      ...(isNonEmptyString(item.title) ? { title: item.title } : {}),
      ...(target ? { target } : {}),
      ...(Array.isArray(item.sourceIds) ? { sourceIds: item.sourceIds.filter(isNonEmptyString) } : {}),
      ...(Number.isInteger(item.durationMinutes) && Number(item.durationMinutes) > 0 ? { durationMinutes: Number(item.durationMinutes) } : {}),
      ...(typeof item.durationEstimated==='boolean'?{durationEstimated:item.durationEstimated}:{}),
      ...optionalString(item, "location"),
      ...(typeof item.notes === "string" ? { notes: item.notes } : {}),
      ...optionalReminderMinutes(item),
    });
  }
  return {
    ok: true,
    action: {
      type: "propose_schedule",
      ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
      items,
      ...(typeof value.autoCreate === "boolean" ? { autoCreate: value.autoCreate } : {}),
      ...bounds,
      ...(isSchedulePreferredWindow(value.preferredWindow) ? { preferredWindow: value.preferredWindow } : {}),
      ...(Number.isInteger(value.optionCount) ? { optionCount: Number(value.optionCount) } : {}),
      ...(isScheduleContextRef(value.contextRef) ? { contextRef: value.contextRef } : {}),
    },
  };
}

function isSchedulePreferredWindow(value: unknown): value is SchedulePreferredWindow {
  return value === "morning" || value === "afternoon" || value === "evening" || value === "later";
}

function isScheduleContextRef(value: unknown): value is ScheduleContextRef {
  return value === "pending_schedule";
}

function normalizeInternalRememberTodo(value: Record<string, unknown>): ContractResult {
  const notes=normalizeTodoNotes(value);if(!notes)return clarify(["notes"]);
  const constraints=normalizeTodoConstraints(value);if(!constraints)return clarify(["durationMinutes"]);
  if (!isNonEmptyString(value.title)) return clarify(["title"]);
  if (value.date !== undefined && (!isNonEmptyString(value.date) || !isValidDate(value.date))) return clarify(["date"]);
  if (value.preferredWindow !== undefined && !isSchedulePreferredWindow(value.preferredWindow)) return clarify(["preferredWindow"]);
  if (value.startTime !== undefined && (!isNonEmptyString(value.startTime) || !isValidTime(value.startTime))) return clarify(["startTime"]);
  const recurrence = normalizeRecurrenceRule(value.recurrence, typeof value.date === "string" ? value.date : undefined);
  if (value.recurrence !== undefined && !recurrence) return clarify(["recurrence"]);
  const reminderAt = normalizeTodoReminderAt(value.reminderAt);
  if (value.reminderAt !== undefined && (!reminderAt || recurrence)) return clarify(["reminderAt"]);
  return {
    ok: true,
    action: {
      type: "remember_todo",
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
  };
}

function normalizeInternalScheduleConfirmation(value: Record<string, unknown>): ContractResult {
  if (typeof value.confirmed !== "boolean") return clarify(["confirmed"]);
  const itemChanges = normalizeScheduleItemChanges(value.itemChanges);
  if (value.itemChanges !== undefined && itemChanges.length === 0) return clarify(["itemChanges"]);
  if (!value.confirmed && (value.optionNumber !== undefined || value.itemChanges !== undefined)) return clarify(["confirmed"]);
  return {
    ok: true,
    action: {
      type: "confirm_schedule",
      confirmed: value.confirmed,
      ...(Number.isInteger(value.optionNumber) && Number(value.optionNumber) > 0 ? { optionNumber: Number(value.optionNumber) } : {}),
      ...(itemChanges.length > 0 ? { itemChanges } : {}),
    },
  };
}

function normalizeInternalDeleteRequest(value: Record<string, unknown>): ContractResult {
  if(Object.keys(value).some(key=>!["type","target","confirmed"].includes(key))||value.confirmed!==undefined&&typeof value.confirmed!=="boolean")return {ok:false,reason:"malformed_decision",message:"单项删除参数无效，尚未执行。"};
  if (!isRecord(value.target)) return clarify(["target"]);
  const target = normalizeInternalTarget(value.target);
  if (!target) return clarify(["target"]);
  return { ok: true, action: { type: "request_delete_event", target,...(typeof value.confirmed==="boolean"?{confirmed:value.confirmed}:{}) } };
}

function normalizeInternalDeleteEventsRequest(value: Record<string, unknown>): ContractResult {
  if (!isRecord(value.query)) return clarify(["query"]);
  const query = normalizeQuery(value.query);
  if (!query) return clarify(["query"]);
  return { ok: true, action: { type: "request_delete_events", query } };
}

function normalizeInternalDeleteConfirmation(value: Record<string, unknown>): ContractResult {
  if (typeof value.confirmed !== "boolean") return clarify(["confirmed"]);
  const itemNumbers = normalizeItemNumbers(value.itemNumbers);
  if (value.itemNumbers !== undefined && itemNumbers.length === 0) return clarify(["itemNumbers"]);
  return {
    ok: true,
    action: {
      type: "confirm_delete",
      confirmed: value.confirmed,
      ...(itemNumbers.length > 0 ? { itemNumbers } : {}),
    },
  };
}

function normalizeInternalCreateConfirmation(value: Record<string, unknown>): ContractResult {
  if (typeof value.confirmed !== "boolean") return clarify(["confirmed"]);
  const { confirmed, optionNumber, confirmationRef } = value;
  if (optionNumber !== undefined && (!confirmed || optionNumber !== 1 && optionNumber !== 2)) return clarify(["confirmed"]);
  if (confirmationRef !== undefined && (typeof confirmationRef !== "string" || !/^confirm:[a-f0-9]{24}$/.test(confirmationRef))) return clarify(["confirmed"]);
  return { ok: true, action: { type: "confirm_create", confirmed,
    ...(optionNumber !== undefined ? { optionNumber } : {}),
    ...(confirmationRef ? { confirmationRef } : {}),
  } };
}

function normalizeInternalTarget(value: Record<string, unknown>): EventReference | null {
  if (value.kind === "last_event") return { kind: "last_event", eventId: isNonEmptyString(value.eventId) ? value.eventId : "" };
  if (value.kind === "briefing_item" && Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0) {
    return { kind: "briefing_item", itemNumber: Number(value.itemNumber) };
  }
  if (value.kind === "recent_event_item" && Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0) {
    return { kind: "recent_event_item", itemNumber: Number(value.itemNumber) };
  }
  if (value.kind === "event_query") return normalizeEventQueryReference(value);
  return null;
}

function normalizeEventQueryReference(value: Record<string, unknown>): EventQueryReference | null {
  const selection=normalizeEventTargetSelection(value);if(!selection)return null;
  const query: EventQueryReference = { kind: "event_query",...selection };
  if (isNonEmptyString(value.date) && isValidDate(value.date)) query.date = value.date;
  if (
    isRecord(value.range) &&
    isNonEmptyString(value.range.startDate) &&
    isNonEmptyString(value.range.endDate) &&
    isValidDate(value.range.startDate) &&
    isValidDate(value.range.endDate)
  ) {
    query.range = { startDate: value.range.startDate, endDate: value.range.endDate };
  }
  if (value.timeWindow === "morning" || value.timeWindow === "afternoon" || value.timeWindow === "evening") {
    query.timeWindow = value.timeWindow;
  }
  if (isNonEmptyString(value.title)) query.title = value.title.trim();

  const hasDateScope = Boolean(query.date || query.range);
  const hasTargetSignal = Boolean(query.title || query.startTime || query.timeWindow || query.location || query.timeOrder);
  if (!hasTargetSignal) return null;
  if (!hasDateScope && !query.title) return null;
  return query;
}

function normalizeTodoTarget(value: Record<string, unknown>): TodoTarget | null {
  const target: TodoTarget = {
    ...(isNonEmptyString(value.seedId) ? { seedId: value.seedId } : {}),
    ...(Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0 ? { itemNumber: Number(value.itemNumber) } : {}),
    ...normalizeItemNumbersField(value.itemNumbers),
    ...(isNonEmptyString(value.title) ? { title: value.title.trim() } : {}),
    ...(isTodoTargetGroup(value.group) ? { group: value.group } : {}),
  };
  return Object.keys(target).length > 0 ? target : null;
}

function isTodoTargetGroup(value: unknown): value is TodoTargetGroup {
  return value === "pending_schedule" || value === "pending_reminder" || value === "pending_todo" || value === "all";
}

function normalizeItemNumbersField(value: unknown): { itemNumbers?: number[] } {
  if (!Array.isArray(value)) return {};
  const itemNumbers = [...new Set(value.filter((item): item is number => Number.isInteger(item) && item > 0))];
  return itemNumbers.length > 0 ? { itemNumbers } : {};
}

function normalizeTodoPatch(value: Record<string, unknown>): TodoPatch | null {
  const notes=normalizeTodoNotes(value);if(!notes)return null;
  const constraints=normalizeTodoConstraints(value,true);if(!constraints)return null;
  const reminderAt = normalizeTodoReminderAt(value.reminderAt);
  if (value.reminderAt !== undefined && (!reminderAt || value.clearReminder === true)) return null;
  const patch: TodoPatch = {
    ...notes,
    ...constraints,
    ...(isNonEmptyString(value.title) ? { title: value.title.trim() } : {}),
    ...(isNonEmptyString(value.targetDate) && isValidDate(value.targetDate) ? { targetDate: value.targetDate } : {}),
    ...(reminderAt ? { reminderAt } : {}),
    ...(value.clearReminder === true ? { clearReminder: true } : {}),
  };
  return Object.keys(patch).length > 0 ? patch : null;
}

function normalizeQuery(value: Record<string, unknown>): EventQuery | null {
  if (isNonEmptyString(value.date) && isValidDate(value.date)) return { date: value.date };
  if (
    isRecord(value.range) &&
    isNonEmptyString(value.range.startDate) &&
    isNonEmptyString(value.range.endDate) &&
    isValidDate(value.range.startDate) &&
    isValidDate(value.range.endDate)
  ) {
    return { range: { startDate: value.range.startDate, endDate: value.range.endDate } };
  }

  return null;
}

function normalizeItemNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is number => Number.isInteger(item) && item > 0))];
}

function normalizeScheduleItemChanges(value: unknown): ScheduleItemChange[] {
  if (!Array.isArray(value)) return [];
  const changes: ScheduleItemChange[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const bounds=normalizeTimeBounds(item,true);if(!bounds)return [];
    const excluded=normalizeExcludedWindowFields(item);if(!excluded)return [];
    const invalid = invalidEventDateTime(item, ["date", "startTime"]);
    if (invalid) return [];
    const change: ScheduleItemChange = {
      ...excluded,
      ...bounds,
      ...(Number.isInteger(item.itemNumber) && Number(item.itemNumber) > 0 ? { itemNumber: Number(item.itemNumber) } : {}),
      ...optionalString(item, "date"),
      ...optionalString(item, "startTime"),
      ...optionalString(item, "title"),
      ...optionalString(item, "location"),
      ...(typeof item.notes === "string" ? { notes: item.notes } : {}),
      ...optionalReminderMinutes(item),
    };
    if (Object.keys(change).length > 0) changes.push(change);
  }
  return changes;
}

function normalizeCreateEvent(value: Record<string, unknown>): ContractResult {
  const event = value.event;
  if (!isRecord(event)) {
    return clarify(["title", "date", "startTime"]);
  }

  const notes = normalizeTodoNotes(event);
  if (!notes) return clarify(["notes"]);
  const missing = ["title", "date", "startTime"].filter((key) => !isNonEmptyString(event[key]));
  if (missing.length > 0) return clarify(missing, normalizePatch(event));
  const invalid = invalidEventDateTime(event, ["date", "endDate", "startTime", "endTime"]);
  if (invalid) return clarify([invalid]);

  return {
    ok: true,
    action: {
      type: "create_event",
      event: {
        title: event.title as string,
        date: event.date as string,
        startTime: event.startTime as string,
        ...optionalString(event, "endTime"),
        ...optionalString(event, "endDate"),
        ...optionalString(event, "location"),
        ...notes,
        ...optionalReminderMinutes(event),
        ...(event.reminderAtStart === true ? { reminderAtStart: true } : {}),
        ...(Array.isArray(event.sourceIds) ? { sourceIds: event.sourceIds.filter(isNonEmptyString) } : {}),
      },
    },
  };
}

function normalizeListEvents(value: Record<string, unknown>): ContractResult {
  if(value.forDecision!==undefined&&typeof value.forDecision!=="boolean")return {ok:false,reason:"malformed_decision",message:"本轮日历核对条件无效，尚未执行。"};
  if(value.forDecision===true){const query=normalizeDialogueQuery(value);return query?{ok:true,action:{type:"list_events",...query,forDecision:true}}:{ok:false,reason:"malformed_decision",message:"本轮日历核对只能读取明确日期或最多31天的范围。"};}
  if (isNonEmptyString(value.date)) {
    if (!isValidDate(value.date)) return clarify(["date"]);
    return { ok: true, action: { type: "list_events", date: value.date } };
  }

  if (isRecord(value.range) && isNonEmptyString(value.range.startDate) && isNonEmptyString(value.range.endDate)) {
    if (!isValidDate(value.range.startDate)) return clarify(["startDate"]);
    if (!isValidDate(value.range.endDate)) return clarify(["endDate"]);
    return {
      ok: true,
      action: {
        type: "list_events",
        range: {
          startDate: value.range.startDate,
          endDate: value.range.endDate,
        },
      },
    };
  }

  return clarify(["date"]);
}

function normalizeUpdateEvent(value: Record<string, unknown>): ContractResult {
  if (isRecord(value.patch) && !validAppendNotesPatch(value.patch)) return clarify(["patch"]);
  if (!isRecord(value.target)) return clarify(["target"]);
  const target = normalizeContextUpdateTarget(value.target)||normalizeTarget(value.target);
  if (!target) return clarify(["target"]);
  if(value.adjustment!==undefined)return normalizeAdjustedUpdate(value,target);
  if (!isRecord(value.patch) || Object.keys(value.patch).length === 0) return clarify(["patch"]);
  const invalid = invalidEventDateTime(value.patch, ["date", "endDate", "startTime", "endTime"]);
  if (invalid) return clarify([invalid]);
  const patch = updatePatchNotes(value.patch, normalizePatch(value.patch));
  if (!hasExecutablePatch(patch)) return clarify(["patch"]);

  return {
    ok: true,
    action: {
      type: "update_event",
      target,
      patch,
    },
  };
}

function normalizeDailyBriefing(value: Record<string, unknown>): ContractResult {
  if (value.briefingType !== "morning" && value.briefingType !== "evening") {
    return clarify(["briefingType"]);
  }
  if (value.date !== undefined && (!isNonEmptyString(value.date) || !isValidDate(value.date))) return clarify(["date"]);

  return {
    ok: true,
    action: {
      type: "daily_briefing",
      briefingType: value.briefingType,
      ...(isNonEmptyString(value.date) ? { date: value.date } : {}),
    },
  };
}

function normalizeClarify(value: Record<string, unknown>): ContractResult {
  if(value.responseMode!==undefined&&!validClarificationMode(value.responseMode))return {ok:false,reason:"malformed_decision",message:"草案回复方式无效，尚未执行。"};
  if(value.resolution!==undefined){const resolution=normalizeBusinessResolution(value.resolution);if(!resolution||value.createDraft!==undefined)return {ok:false,reason:"malformed_decision",message:"日程选择条件无效，尚未修改。"};return {ok:true,action:{type:"clarify",question:"请核对日程选择。",missing:[resolution.kind==="target"?"target":"timeAdjustment"],resolution}};}
  const missing = normalizeBusinessMissing(value.missing);
  if (!missing) return { ok: true, action: { type: "scope_decline" } };
  let createDraft: ClarifyEventDraft = {};
  try { if(isRecord(value.createDraft)) createDraft=resolveClarifyDraft({}, {...normalizePatch(value.createDraft),...unqualifiedDraftFields(value.createDraft,missing),...(value.createDraft.durationMinutes!==undefined?{durationMinutes:value.createDraft.durationMinutes}:{})}); } catch { return {ok:false,reason:"malformed_decision",message:"待补草案的用时或起止时间无效，尚未执行。"}; }
  return {
    ok: true,
    action: {
      type: "clarify",
      question: businessQuestionForMissing(missing),
      missing,
      ...(validClarificationMode(value.responseMode)?{responseMode:value.responseMode}:{}),
      ...(Object.keys(createDraft).length > 0 ? { createDraft } : {}),
    },
  };
}

function normalizeTarget(value: Record<string, unknown>): EventReference | null {
  if (value.kind === "last_event" && isNonEmptyString(value.eventId)) {
    return { kind: "last_event", eventId: value.eventId };
  }

  if (value.kind === "briefing_item" && Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0) {
    return { kind: "briefing_item", itemNumber: Number(value.itemNumber) };
  }

  if (value.kind === "recent_event_item" && Number.isInteger(value.itemNumber) && Number(value.itemNumber) > 0) {
    return { kind: "recent_event_item", itemNumber: Number(value.itemNumber) };
  }

  if (value.kind === "event_query") return normalizeEventQueryReference(value);

  return null;
}

function normalizePatch(value: Record<string, unknown>): Partial<EventDraft> {
  return {
    ...optionalString(value, "title"),
    ...optionalString(value, "date"),
    ...optionalString(value, "startTime"),
    ...optionalString(value, "endTime"),
    ...optionalString(value, "endDate"),
    ...(typeof value.location==="string"&&value.location.length<=2000?{location:value.location}:{}),
    ...(typeof value.notes==="string"&&value.notes.length<=2000?{notes:value.notes}:{}),
    ...optionalReminderMinutes(value),
    ...(typeof value.reminderAtStart === "boolean" ? { reminderAtStart: value.reminderAtStart } : {}),
    ...(Array.isArray(value.sourceIds) ? { sourceIds: value.sourceIds.filter(isNonEmptyString) } : {}),
  };
}

// 判断修改是否能真正生成飞书 patch，避免空修改被当成成功。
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
    typeof value.reminderAtStart === "boolean" ||
    typeof value.reminderMinutes === "number" ||
    (Array.isArray(value.reminderMinutes) && value.reminderMinutes.some((item) => typeof item === "number"))
  );
}

// 校验合同层的日期时间，避免 mapper 生成 NaN timestamp。
function invalidEventDateTime(value: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    if (key.toLowerCase().includes("date") && isNonEmptyString(value[key]) && !isValidDate(value[key])) return key;
    if (key.toLowerCase().includes("time") && isNonEmptyString(value[key]) && !isValidTime(value[key])) return key;
  }

  return null;
}

function clarify(missing: string[], createDraft: Partial<EventDraft> = {}): ContractResult {
  return {
    ok: true,
    action: {
      type: "clarify",
      question: questionForMissing(missing),
      missing,
      ...(Object.keys(createDraft).length > 0 ? { createDraft } : {}),
    },
  };
}

function questionForMissing(fields: string[]): string {
  if (fields.includes("date") && fields.includes("startTime")) return "这个日程是哪天几点？";
  if (fields.includes("date")) return "这个日程是哪一天？";
  if (fields.includes("startTime")) return "这个日程几点开始？";
  if (fields.includes("title")) return "我会根据内容整理标题；请再发一次要记录的原文。";

  const field = fields[0] || "unknown";
  const questions: Record<string, string> = {
    date: "这个日程是哪一天？",
    startTime: "这个日程几点开始？",
    target: "你想改哪一个日程？",
    patch: "你想把这个日程改成什么？",
    briefingType: "你想看早报还是晚报？",
    question: "还需要补充哪个信息？",
  };
  return questions[field] || "请补充这个日程的关键信息。";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 只接收日期和空档条件。时间由日历计算，模型不能传入外部联系或决定发给谁。
export function normalizeAvailabilityMessage(value: Record<string, unknown>): AvailabilityMessageArguments | undefined {
  if (Object.keys(value).some(key => !['dates', 'preferredWindow', 'startTime', 'endTime', 'durationMinutes'].includes(key))) return;
  const { dates, preferredWindow, startTime, endTime, durationMinutes } = value;
  if (!Array.isArray(dates) || dates.length < 1 || dates.length > 7 || dates.some(date => typeof date !== 'string' || !isValidDate(date))) return;
  const unique = [...new Set(dates as string[])].sort();
  if (Date.parse(unique.at(-1)!) - Date.parse(unique[0]) > 13 * 86400000) return;
  if (preferredWindow !== undefined && preferredWindow !== 'morning' && preferredWindow !== 'afternoon' && preferredWindow !== 'evening') return;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
  if (startTime !== undefined && (typeof startTime !== 'string' || !clock.test(startTime))) return;
  if (endTime !== undefined && (typeof endTime !== 'string' || !clock.test(endTime))) return;
  if (startTime && endTime && startTime >= endTime) return;
  if (durationMinutes !== undefined && (typeof durationMinutes !== 'number' || !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 720)) return;
  return { dates: unique, preferredWindow, startTime, endTime, durationMinutes };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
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

function optionalString(value: Record<string, unknown>, key: string): Record<string, string> {
  return isNonEmptyString(value[key]) ? { [key]: value[key] } : {};
}

function optionalNumber(value: Record<string, unknown>, key: string): Record<string, number> {
  return typeof value[key] === "number" ? { [key]: value[key] } : {};
}

function optionalReminderMinutes(value: Record<string, unknown>): Record<string, number | number[]> {
  if (typeof value.reminderMinutes === "number") return { reminderMinutes: value.reminderMinutes };
  if (Array.isArray(value.reminderMinutes)) {
    const minutes = [...new Set(value.reminderMinutes.filter((item): item is number => Number.isInteger(item) && item > 0))].sort((a, b) => b - a).slice(0, 3);
    if (minutes.length > 0) return { reminderMinutes: minutes };
    return value.reminderMinutes.some((item) => item === 0) ? { reminderMinutes: 0 } : {};
  }
  return {};
}

// 当前候选仅对修改开放，删除仍沿用原目标合同。
function normalizeContextUpdateTarget(value:Record<string,unknown>):ContextEventReference|undefined{return value.kind==='context_event'&&Object.keys(value).every(key=>['kind','ref'].includes(key))&&typeof value.ref==='string'&&/^event-ref:[a-f0-9]{24}$/.test(value.ref)?{kind:'context_event',ref:value.ref}:undefined;}
// 相对修改与绝对日期时间不能混在一轮，实际起止由修改流程回读。
function normalizeAdjustedUpdate(value:Record<string,unknown>,target:UpdateEventReference):ContractResult{const adjustment=normalizeTimeAdjustment(value.adjustment);const patch=isRecord(value.patch)?updatePatchNotes(value.patch,normalizePatch(value.patch)):{};if(isRecord(value.patch)&&!validAppendNotesPatch(value.patch)||!adjustment||value.patch!==undefined&&!isRecord(value.patch)||Object.keys(patch).some(key=>['date','startTime','endDate','endTime'].includes(key)))return {ok:false,reason:'malformed_decision',message:'相对时间调整条件无效，尚未修改。'};return {ok:true,action:{type:'update_event',target,patch,adjustment}};}
