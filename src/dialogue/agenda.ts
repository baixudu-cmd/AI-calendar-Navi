// 安排事实读取：只读合并真实日历、待办和未确认方案，分别标明日期范围与读取覆盖，不调用模型或写入业务状态。
import {validClarifyDuration} from '../contract/clarify-draft.js';
import type { CalendarAdapter } from "../calendar/action-executor.js";
import type { FeishuCalendarEvent, ListEventsInput } from "../calendar/feishu/types.js";
import { calendarDayInterval, calendarEventInterval } from "../calendar/time-interval.js";
import { normalizeSeedPlanningFields, type SeedLiteItem, type SeedLiteStore, type SeedPlanningFields } from "../seed-lite/index.js";
import type { ShortTermStateStore } from "../state/index.js";
import { buildConversationContext } from "../state/conversation.js";

export type AgendaQuery = ListEventsInput & { timezone?: string };
export type AgendaTodo = SeedPlanningFields & { id: string; title: string; status: "unscheduled"; kind: "todo" | "reminder"; targetDate?: string; reminderAt?: string; dateStatus: "dated" | "undated"; carriedOver?: boolean };
export type AgendaPendingItem = { id: string; title: string; date?: string; startTime?: string; endDate?: string; endTime?: string; location?: string; durationMinutes?:number; status: "unconfirmed" | "uncertain"; occupied: false | "unknown" };
export type AgendaProposal = AgendaPendingItem & { optionNumber: number };
export type AgendaPlan = { id: string; status: "draft" | "executing" | "uncertain"; expired: boolean; confirmationAllowed: boolean; completedCount: number; items: AgendaPendingItem[]; unscheduled: Array<{ taskId: string; title: string; reason: string }> };
export type AgendaResult = { ok: true; events: FeishuCalendarEvent[]; todos: AgendaTodo[]; undatedTodos: AgendaTodo[]; pending: { clarifications: AgendaPendingItem[]; proposals: AgendaProposal[]; proposalOptionsMutuallyExclusive: true; plan?: AgendaPlan }; coverage: { range: { startDate: string; endDate: string }; timezone: string; readAt: string; calendar: "complete"; todos: "complete" | "unavailable"; todoSource: "store" | "state-snapshot" | "unavailable"; contextPartial: boolean } } | { ok: false; message: string };
type Window = { startDate: string; endDate: string; start: number; end: number };

// 范围内有日期事项与未定期事项分别返回；任何读取或事实校验失败都不能冒充空安排。
export async function readAgenda(input: { query: AgendaQuery; calendar: CalendarAdapter; seedStore?: SeedLiteStore; state: ShortTermStateStore; now?: string; timezone?: string }): Promise<AgendaResult> {
  try {
    const window = readWindow(input.query), timezone = input.timezone || input.query.timezone || "Asia/Shanghai";
    new Intl.DateTimeFormat("zh-CN", { timeZone: timezone }).format();
    const now = input.now || new Date().toISOString();
    if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(now) || !Number.isFinite(Date.parse(now))) throw new Error("invalid read time");
    const snapshot = input.state.snapshot(), context = buildConversationContext(snapshot);
    const listed = await input.calendar.listEvents({ range: { startDate: window.startDate, endDate: window.endDate } });
    if (!listed.ok) return { ok: false, message: "未能完整读取这段时间的日历，暂时无法判断安排与忙闲。" };
    if (!Array.isArray(listed.data)) throw new Error("invalid calendar result");
    const eventIds = new Set<string>();
    const events = listed.data.flatMap(raw => {
      const event = readEvent(raw);
      if (eventIds.has(event.id)) throw new Error("duplicate event");
      eventIds.add(event.id);
      const interval = calendarEventInterval(event)!;
      const overlaps = event.end ? interval.startMinute < window.end && interval.endMinute > window.start : interval.startMinute >= window.start && interval.startMinute < window.end;
      return overlaps ? [event] : [];
    });
    const stored = input.seedStore ? await input.seedStore.list() : undefined;
    if (stored !== undefined && !Array.isArray(stored)) throw new Error("invalid todos");
    const snapshotItems = snapshot.seed_items;
    const source = stored || snapshotItems || [];
    const todos: AgendaTodo[] = [], undatedTodos: AgendaTodo[] = [], todoIds = new Set<string>();
    for (const raw of source) {
      if (raw.status === "shelved") continue;
      const todo = readTodo(raw);
      if (todoIds.has(todo.id)) throw new Error("duplicate todo");
      todoIds.add(todo.id);
      const dates = [todo.targetDate, todo.deadline, todo.reminderAt?.slice(0, 10)].filter((value): value is string => !!value);
      // 延续只说明事项原有日期早于查询范围；是否今天已逾期由回复层按真实当前日期判断。
      const carriedOver = [todo.targetDate, todo.deadline].some(date => date !== undefined && date < window.startDate);
      if (!dates.length) undatedTodos.push(todo);
      else if (carriedOver || dates.some(date => date >= window.startDate && date <= window.endDate)) todos.push({ ...todo, ...(carriedOver ? { carriedOver: true } : {}) });
    }
    const clarifications = context.pending.flatMap(item => {
      const pending = readPending({ ...item.draft, id: item.id }, item.status === "uncertain");
      return pendingOverlaps(pending, window) ? [pending] : [];
    });
    const proposals: AgendaProposal[] = [];
    for (const option of snapshot.pending_schedule?.options || []) {
      if (!Number.isSafeInteger(option.optionNumber) || option.optionNumber < 1) throw new Error("invalid proposal option");
      for (const item of option.items) {
        const projected = readPending({ ...item, id: `proposal:${option.optionNumber}:${item.itemNumber}` });
        if (pendingOverlaps(projected, window)) proposals.push({ ...projected, optionNumber: option.optionNumber });
      }
    }
    let plan: AgendaPlan | undefined;
    if (snapshot.pending_plan) {
      const original = snapshot.pending_plan;
      if (!Number.isFinite(original.expiresAt) || !["draft", "executing", "uncertain"].includes(original.status)) throw new Error("invalid plan");
      const expired = original.expiresAt <= Date.parse(now);
      plan = { id: text(original.id, 300), status: original.status, expired, confirmationAllowed: original.status === "draft" && !expired, completedCount: original.completedCount,
        items: original.items.flatMap((item, index) => {
          const projected = readPending({ ...item, id: `plan-item:${original.id}:${index + 1}` }, original.status !== "draft");
          return pendingOverlaps(projected, window) ? [projected] : [];
        }),
        unscheduled: original.unscheduled.map(item => ({ taskId: text(item.taskId, 300), title: text(item.title, 1000), reason: text(item.reason, 2000) })) };
    }
    return { ok: true, events, todos, undatedTodos, pending: { clarifications, proposals, proposalOptionsMutuallyExclusive: true, ...(plan ? { plan } : {}) }, coverage: { range: { startDate: window.startDate, endDate: window.endDate }, timezone, readAt: now, calendar: "complete", todos: stored ? "complete" : "unavailable", todoSource: stored ? "store" : snapshotItems ? "state-snapshot" : "unavailable", contextPartial: context.partial } };
  } catch { return { ok: false, message: "安排来源读取失败或存在无效业务字段，暂时无法给出可核对的安排总览。" }; }
}

// 查询只接受单日或有界日期范围，不把未明确日期的请求扩大为所有历史。
function readWindow(query: AgendaQuery): Window {
  if (query.date && query.range) throw new Error("ambiguous range");
  const startDate = query.date || query.range?.startDate, endDate = query.date || query.range?.endDate;
  if (!date(startDate) || !date(endDate)) throw new Error("invalid range");
  const start = calendarDayInterval(startDate)!, end = calendarDayInterval(endDate)!;
  if (endDate < startDate || end.startMinute - start.startMinute > 30 * 1440) throw new Error("large range");
  return { startDate, endDate, start: start.startMinute, end: end.endMinute };
}

// 只复制可解释业务字段；没有结束时间的事实保持未知时长，不补写默认结束时刻。
function readEvent(raw: FeishuCalendarEvent): FeishuCalendarEvent {
  if (!record(raw)) throw new Error("invalid event");
  const event: FeishuCalendarEvent = { id: text(raw.id, 500), title: text(raw.title, 1000), start: text(raw.start, 100) };
  if (raw.end !== undefined) event.end = text(raw.end, 100);
  if (!calendarEventInterval(event)) throw new Error("invalid event time");
  if (raw.location !== undefined && raw.location !== "") event.location = text(raw.location, 2000);
  if (raw.notes !== undefined && raw.notes !== "") event.notes = text(raw.notes, 16000);
  if (raw.recurrence !== undefined && raw.recurrence !== "") event.recurrence = text(raw.recurrence, 2000);
  if (raw.busy !== undefined) { if (typeof raw.busy !== "boolean") throw new Error("invalid busy"); event.busy = raw.busy; }
  return event;
}

// 待办的指定日期和截止日期分别保留；已有日期也不代表已经写入日历。
function readTodo(raw: SeedLiteItem): AgendaTodo {
  if (!record(raw)) throw new Error("invalid todo");
  const planning = normalizeSeedPlanningFields(raw);
  if (raw.targetDate !== undefined && !date(raw.targetDate)) throw new Error("invalid target date");
  if (raw.reminderAt !== undefined && (typeof raw.reminderAt !== "string" || !calendarEventInterval({ start: raw.reminderAt }))) throw new Error("invalid reminder date");
  const dated = !!(raw.targetDate || planning.deadline || raw.reminderAt);
  return { id: text(raw.seedId, 500), title: text(raw.title, 1000), ...planning, status: "unscheduled", kind: raw.reminderAt || raw.reminderAtStart ? "reminder" : "todo", ...(raw.targetDate ? { targetDate: raw.targetDate } : {}), ...(raw.reminderAt ? { reminderAt: raw.reminderAt } : {}), dateStatus: dated ? "dated" : "undated" };
}

// 待补和推荐保持未确认身份，写入未知的方案不能声称没有占用。
function readPending(raw: Record<string, unknown>, uncertain = false): AgendaPendingItem {
  const result: AgendaPendingItem = { id: text(raw.id, 500), title: raw.title === undefined ? "未命名事项" : text(raw.title, 1000), status: uncertain ? "uncertain" : "unconfirmed", occupied: uncertain ? "unknown" : false };
  for (const key of ["date", "endDate"] as const) if (raw[key] !== undefined) { if (!date(raw[key])) throw new Error("invalid pending date"); result[key] = raw[key]; }
  for (const key of ["startTime", "endTime"] as const) if (raw[key] !== undefined) { if (typeof raw[key] !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(raw[key])) throw new Error("invalid pending clock"); result[key] = raw[key]; }
  if(raw.durationMinutes!==undefined){if(!validClarifyDuration(raw.durationMinutes))throw new Error('invalid pending duration');result.durationMinutes=raw.durationMinutes;}
  if (raw.location !== undefined && raw.location !== "") result.location = text(raw.location, 2000);
  return result;
}

// 完整时间使用半开区间比较，日期草案按已知日期筛选，不凭空计算占用。
function pendingOverlaps(item: AgendaPendingItem, window: Window): boolean {
  if (!item.date) return true;
  if (!item.startTime || !item.endTime) return item.date <= window.endDate && (item.endDate || item.date) >= window.startDate;
  const interval = calendarEventInterval({ start: `${item.date} ${item.startTime}`, end: `${item.endDate || item.date} ${item.endTime}` });
  if (!interval) throw new Error("invalid pending interval");
  return interval.startMinute < window.end && interval.endMinute > window.start;
}

// 字段长度超限时拒绝读取，不截断后让模型误认事实完整。
function text(value: unknown, max: number): string { if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("invalid business text"); return value; }
// 日期必须真实存在，不能只匹配字符串外形。
function date(value: unknown): value is string { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && calendarDayInterval(value) !== null; }
// 来源只接受普通业务对象，不遍历任意外部扩展。
function record(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
