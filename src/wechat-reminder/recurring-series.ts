// 重复提醒模板的纯计算：校验、滚动生成、过期和取消；文件锁与发送仍由index负责。
import type { EventDraft, RecurrenceRuleDraft } from "../contract/index.js";
import type { WechatReminderJob } from "./index.js";
import { expandRecurringDraft } from "../calendar/recurrence-expansion.js";
import { CALENDAR_CAPABILITIES } from "../config/calendar-capabilities.js";
import {reminderJobStartAt,reminderLocalDate} from "./local-clock.js";
// 队列入口与重复模板共用时刻及实例身份规则。
export {reminderJobStartAt,reminderStartAt} from "./local-clock.js";
export {reminderMatchesEvent} from "./event-reference.js";

type RecurringEvent = EventDraft & { recurrence: RecurrenceRuleDraft };
export type InstanceReminderSettings = { leadMinutes: number[]; leadSource?: "explicit" | "at_start"; includeAtStart?: true };
export type InstanceReminderOverride = InstanceReminderSettings & { instanceId: string };
export type RecurringReminderSeries = InstanceReminderSettings & { eventId: string; event: RecurringEvent; timezone?:string; registeredAt: string; excludedOccurrences?: string[]; reminderOverrides?: InstanceReminderOverride[] };
export type EventReminderSettings = InstanceReminderSettings & {eventId:string};
export type ReminderDocument = { jobs: WechatReminderJob[]; recurringSeries: RecurringReminderSeries[]; eventSettings?:EventReminderSettings[] };
export type BuildJobs = (event: { id: string; title: string; start: string; location?: string; notes?: string }, leads: number[], options: { leadSource?: "explicit" | "at_start"; includeAtStart?:boolean; timezone?:string }) => WechatReminderJob[];
const DAY_MS = 86_400_000;

// 新模板字段损坏时拒绝操作；不能把不可读模板当成空数组覆盖。
export function normalizeRecurringSeries(value: unknown): RecurringReminderSeries[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("重复提醒模板格式损坏，未更新队列。");
  if (value.length > CALENDAR_CAPABILITIES.maxRecurringSeries) throw new Error(`重复提醒模板超过上限${CALENDAR_CAPABILITIES.maxRecurringSeries}，未更新队列。`);
  const seen = new Set<string>();
  return value.map(item => {
    if (!record(item) || typeof item.eventId !== "string" || !item.eventId.trim() || !record(item.event) || !Array.isArray(item.leadMinutes)) throw new Error("重复提醒模板缺少必要字段，未更新队列。");
    if (seen.has(item.eventId)) throw new Error("重复提醒模板编号重复，未更新队列。");
    seen.add(item.eventId);
    const registration = instant(item.registeredAt, "重复提醒登记时间");
    if(item.timezone !== undefined){
      if(typeof item.timezone !== "string" || !item.timezone)throw new Error("重复提醒的日历时区无效。");
      reminderLocalDate(registration,item.timezone);
    }
    const event = structuredClone(item.event) as RecurringEvent;
    expandRecurringDraft(event, { startDate: event.date, endDate: event.date });
    // 09:00与09:00:00属于同一实例，统一格式才能保留稳定任务编号。
    if (event.startTime.length === 8 && event.startTime.endsWith(":00")) event.startTime = event.startTime.slice(0, 5);
    if (event.endTime?.length === 8 && event.endTime.endsWith(":00")) event.endTime = event.endTime.slice(0, 5);
    const settings = normalizeReminderSettings(item);
    const overrides = normalizeOverrides(item.reminderOverrides, item.eventId);
    const exclusions = item.excludedOccurrences;
    if (exclusions !== undefined && (!Array.isArray(exclusions) || exclusions.some(value => typeof value !== "string" || !/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))))) throw new Error("重复提醒实例排除记录损坏。");
    return { eventId: item.eventId, event, ...settings, registeredAt: item.registeredAt as string, ...(item.timezone && {timezone:item.timezone}), ...(overrides ? { reminderOverrides: overrides } : {}), ...(exclusions ? { excludedOccurrences: [...new Set((exclusions as string[]).map(value => String(Number(value))))] } : {}) };
  });
}

// 更新同一模板只替换尚未发送且结果明确的任务，既有排除和发送事实保留。
export function upsertSeries(document: ReminderDocument, input: RecurringReminderSeries, now: string, build: BuildJobs): ReminderDocument {
  instant(now, "刷新时间");
  const series = normalizeRecurringSeries([input])[0];
  const previous = document.recurringSeries.find(item => item.eventId === series.eventId);
  series.excludedOccurrences = [...new Set([...(previous?.excludedOccurrences || []), ...(series.excludedOccurrences || [])])];
  if (previous?.reminderOverrides || series.reminderOverrides) {
    series.reminderOverrides = [...new Map([...(previous?.reminderOverrides || []), ...(series.reminderOverrides || [])].map(item => [item.instanceId, item])).values()];
  }
  const templates = document.recurringSeries.filter(item => item.eventId !== series.eventId);
  if (templates.length >= CALENDAR_CAPABILITIES.maxRecurringSeries) throw new Error(`重复提醒模板达到上限${CALENDAR_CAPABILITIES.maxRecurringSeries}，未新增。`);
  templates.push(series);
  const jobs = document.jobs.filter(job => !belongs(job, series.eventId) || job.status === "sent" || job.deliveryUncertain);
  return materializeSeries({...document,jobs,recurringSeries:templates},now,build);
}

// 保存单次实例的提醒选择；关闭也留下记录，不能根据任务缺席重新猜测偏好。
export function upsertInstanceReminder(document: ReminderDocument, seriesId: string, instanceId: string, settings: InstanceReminderSettings): ReminderDocument {
  const previous = document.recurringSeries.find(item => item.eventId === seriesId);
  if (!previous || instanceStamp(seriesId, instanceId) === undefined) throw new Error("重复提醒实例不属于已登记系列，未更新设置。");
  const overrides = [...(previous.reminderOverrides || []).filter(item => item.instanceId !== instanceId), { instanceId, ...settings }];
  const updated = normalizeRecurringSeries([{ ...previous, reminderOverrides: overrides }])[0];
  return { ...document, recurringSeries: document.recurringSeries.map(item => item.eventId === seriesId ? updated : item) };
}

// 模板和实例覆盖共用提前量校验，损坏字段不能退回默认值。
export function normalizeReminderSettings(value: Record<string, unknown>): InstanceReminderSettings {
  if (!Array.isArray(value.leadMinutes)) throw new Error("重复提醒提前量字段损坏。");
  if (value.leadSource !== undefined && value.leadSource !== "explicit" && value.leadSource !== "at_start") throw new Error("重复提醒来源标记损坏。");
  if(value.includeAtStart !== undefined && (value.includeAtStart !== true || value.leadSource !== "explicit"))
    throw new Error("重复提醒到点字段损坏。");
  if (value.leadMinutes.some(lead => !Number.isInteger(lead) || lead < 0 || lead > 1440)) throw new Error("重复提醒提前量需要0至1440之间的整数。");
  let leads = [...new Set(value.leadMinutes as number[])].sort((a, b) => b - a);
  if (leads.length > 3) throw new Error("重复提醒最多支持3个提醒时刻，未截断设置。");
  if (value.leadSource === "at_start" && leads.some(lead => lead !== 0)) throw new Error("到点提醒需要使用0分钟提前量。");
  if (value.leadSource !== "at_start") {
    if (leads.includes(0) && leads.length > 1) throw new Error("关闭提醒的0值不能与提前提醒混用。");
    leads = leads.filter(lead => lead > 0);
  }
  return {leadMinutes:leads,...(value.leadSource && {leadSource:value.leadSource}),...(value.includeAtStart === true && {includeAtStart:true})};
}

// 缺少旧字段表示尚无覆盖；非法实例编号或重复覆盖必须报错。
function normalizeOverrides(value: unknown, seriesId: string): InstanceReminderOverride[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("单次提醒覆盖字段损坏。");
  const seen = new Set<string>();
  return value.map(item => {
    if (!record(item) || typeof item.instanceId !== "string" || instanceStamp(seriesId, item.instanceId) === undefined || seen.has(item.instanceId)) throw new Error("单次提醒覆盖的实例编号无效或重复。");
    seen.add(item.instanceId);
    return { instanceId: item.instanceId, ...normalizeReminderSettings(item) };
  });
}

// 每轮仅生成未来窗口内且提醒时刻尚未过去的任务，旧过期任务只保留失败事实。
export function materializeSeries(document: ReminderDocument, nowText: string, build: BuildJobs): ReminderDocument {
  if (document.recurringSeries.length === 0 && !document.jobs.some(job => job.recurringSeriesId||job.parentSeriesId)) return document;
  const now = instant(nowText, "刷新时间"), horizon = now + CALENDAR_CAPABILITIES.recurringReminderDays * DAY_MS;
  const grace = CALENDAR_CAPABILITIES.recurringReminderGraceMinutes * 60_000;
  const jobs = document.jobs.map(job => (job.recurringSeriesId||job.parentSeriesId) && job.status !== "sent" && !job.deliveryUncertain && Date.parse(job.dueAt) + grace < now
    ? { ...job, occurrenceExpired: true, status: "failed" as const, lastError: "本次提醒时刻已过，未补发" } : job);
  const byId = new Map(jobs.map(job => [job.jobId, job]));
  for (const series of document.recurringSeries) {
    if(series.leadMinutes.length === 0 && !series.includeAtStart)continue;
    const registration = instant(series.registeredAt, "重复提醒登记时间");
    const cutoff = Math.max(now, registration), excluded = new Set(series.excludedOccurrences || []);
    const instances = expandRecurringDraft(series.event, { startDate:reminderLocalDate(now,series.timezone),endDate:reminderLocalDate(horizon,series.timezone) });
    for (const event of instances) {
      const start = event.date + " " + event.startTime;
      for(const job of build({id:series.eventId,title:event.title,start,location:event.location,notes:event.notes},series.leadMinutes,{
        leadSource:series.leadSource,includeAtStart:series.includeAtStart,timezone:series.timezone,
      })){
        const startAt = reminderJobStartAt(job);
        if(startAt < cutoff || startAt >= horizon || excluded.has(String(Math.floor(startAt / 1000))))continue;
        if (Date.parse(job.dueAt) < cutoff || byId.has(job.jobId)) continue;
        byId.set(job.jobId, { ...job, recurringSeriesId: series.eventId, occurrenceStart: start });
      }
    }
  }
  return {...document,jobs:[...byId.values()]};
}

// uid_0取消模板；uid_timestamp只排除原实例，普通改期后的新任务仍按自身eventId管理。
export function cancelSeriesAndJobs(document: ReminderDocument, ids: string[]): ReminderDocument {
  const targets = new Set(ids.map(id => id.trim()).filter(Boolean));
  const cancelledInstances = new Map<string, Set<string>>();
  const templates: RecurringReminderSeries[] = [];
  for (const original of document.recurringSeries) {
    if (targets.has(original.eventId)) continue;
    const excluded = new Set(original.excludedOccurrences || []);
    for (const id of targets) {
      const stamp = instanceStamp(original.eventId, id);
      if (stamp !== undefined) excluded.add(stamp);
    }
    cancelledInstances.set(original.eventId, excluded);
    templates.push({ ...original, excludedOccurrences: [...excluded] });
  }
  const jobs = document.jobs.filter(job => {
    if (job.status === "sent"||job.deliveryUncertain) return true;
    if(job.parentSeriesId&&targets.has(job.parentSeriesId))return false;
    if (!job.recurringSeriesId) return !targets.has(job.eventId);
    if (job.deliveryUncertain) return true;
    if (targets.has(job.recurringSeriesId)) return false;
    return !cancelledInstances.get(job.recurringSeriesId)?.has(String(Math.floor(reminderJobStartAt(job) / 1000)));
  });
  const eventSettings = document.eventSettings?.filter(settings => !targets.has(settings.eventId));
  return {...document,jobs,recurringSeries:templates,...(eventSettings && {eventSettings})};
}

// 判断旧首项或带来源元数据的任务是否属于同一系列。
function belongs(job: WechatReminderJob, eventId: string): boolean {
  return job.recurringSeriesId === eventId || job.parentSeriesId === eventId || job.eventId === eventId;
}

// 只读取系列uid之后的原实例秒，不根据新提醒时间猜测被取消实例。
function instanceStamp(seriesId: string, id: string): string | undefined {
  const prefix = `${seriesId.endsWith("_0") ? seriesId.slice(0, -2) : seriesId}_`;
  if (!id.startsWith(prefix)) return undefined;
  const suffix = id.slice(prefix.length);
  if (!/^-?\d+$/.test(suffix) || !Number.isSafeInteger(Number(suffix)) || Number(suffix) === 0) return undefined;
  return String(Number(suffix));
}

// 时间戳必须有明确时区，避免运行机器时区影响滚动窗口。
function instant(value: unknown, label: string): number {
  if (typeof value !== "string" || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(`${label}需要带时区的有效时间戳。`);
  return Date.parse(value);
}

// 检查模板的根对象，不把数组或null视为有效记录。
function record(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
