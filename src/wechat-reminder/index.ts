// 微信提醒任务队列：只基于已知日程登记本地任务，不扫描飞书日历。

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { lock } from "proper-lockfile";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import type { ProactiveDelivery } from "../live/proactive-delivery.js";
import {
  normalizeRecurringSeries, normalizeReminderSettings, upsertSeries, upsertInstanceReminder,
  materializeSeries, cancelSeriesAndJobs, reminderMatchesEvent, reminderJobStartAt,
  reminderStartAt, type InstanceReminderSettings, type RecurringReminderSeries,
  type ReminderDocument,
} from "./recurring-series.js";
export type { RecurringReminderSeries } from "./recurring-series.js";

export type WechatReminderJobStatus = "pending" | "sent" | "failed";

export type WechatReminderJob = {
  jobId: string;
  eventId: string;
  title: string;
  start: string;
  location?: string;
  // 待办提醒使用独立来源和绑定代际，不能按日历日程操作。
  todo?: { seedId: string; bindingId: string; epoch: string };
  // 只保留这次微信补提醒对应的真实发送编号与日历来源。
  snooze?: { receiptId: string; calendarId: string; bindingId: string; epoch: string };
  timezone?: string;
  leadMinutes: number;
  leadSource?: "explicit" | "at_start";
  dueAt: string;
  status: WechatReminderJobStatus;
  lastError?: string;
  lastAttemptAt?: string;
  // 只给本轮确实出现未知发送结果的任务标记，旧失败记录继续原重试。
  deliveryUncertain?: boolean;
  recurringSeriesId?: string;
  parentSeriesId?: string;
  occurrenceStart?: string;
  occurrenceExpired?: boolean;
};

export type WechatReminderStore = {
  withDispatchLock?<T>(run: () => Promise<T>): Promise<T>;
  upsertRecurringSeries?(series: RecurringReminderSeries, now: string): Promise<void>;
  upsertRecurringInstanceReminder?(seriesId: string, instanceId: string, settings: InstanceReminderSettings): Promise<void>;
  materializeRecurringSeries?(now: string): Promise<void>;
  listRecurringSeries?(): Promise<RecurringReminderSeries[]>;
  snapshot?():Promise<ReminderDocument>;
  replaceEventReminders?(writes:EventReminderWrite[]):Promise<void>;
  list(): Promise<WechatReminderJob[]>;
  addMany(jobs: WechatReminderJob[]): Promise<void>;
  cancelForEvents(eventIds: string[]): Promise<void>;
  markSent(jobId: string): Promise<void>;
  markFailed(jobId: string, error: string, attemptedAt: string, deliveryUncertain?: boolean): Promise<void>;
};

export type EventReminderWrite = {
  eventId:string;
  settings:InstanceReminderSettings;
  jobs:WechatReminderJob[];
  seriesId?:string;
};

export type DispatchWechatRemindersInput = {
  store: WechatReminderStore;
  delivery: ProactiveDelivery;
  now: string;
};

export type WechatReminderStatusSummary = {
  ok: boolean;
  total: number;
  pending: number;
  due: number;
  sent: number;
  failed: number;
  nextDueAt?: string;
  failedJobs: Array<{
    jobId: string;
    title: string;
    dueAt: string;
    lastError?: string;
    lastAttemptAt?: string;
  }>;
};

export const DEFAULT_WECHAT_REMINDER_LEAD_MINUTES = [45];
const LEGACY_DEFAULT_WECHAT_REMINDER_LEAD_MINUTES = [40];
const dispatchQueues = new WeakMap<WechatReminderStore, Promise<void>>();

// 内存和文件实现共用同一份jobs与模板合同，外部拿到的快照互不共享引用。
export function createMemoryWechatReminderStore(initialJobs:WechatReminderJob[] = [], initialSeries:RecurringReminderSeries[] = [], initialEventSettings?:unknown):WechatReminderStore {
  let document = normalizeReminderDocument(initialJobs,initialSeries,initialEventSettings);
  return {
    async list() { return structuredClone(document.jobs); },
    async listRecurringSeries() { return structuredClone(document.recurringSeries); },
    async snapshot() { return structuredClone(document); },
    async replaceEventReminders(writes) { document = replaceEventReminders(document,writes); },
    async upsertRecurringSeries(series, now) { document = upsertSeries(document, series, now, buildWechatReminderJobs); },
    async upsertRecurringInstanceReminder(seriesId, instanceId, settings) { document = upsertInstanceReminder(document, seriesId, instanceId, settings); },
    async materializeRecurringSeries(now) { document = materializeSeries(document, now, buildWechatReminderJobs); },
    async addMany(jobs) { document = { ...document, jobs: mergeJobs(document.jobs, jobs) }; },
    async cancelForEvents(ids) { document = cancelSeriesAndJobs(document, ids); },
    async markSent(id) { document = { ...document, jobs: document.jobs.map(job => job.jobId === id ? markJobSent(job) : job) }; },
    async markFailed(id, error, at, unknown) { document = { ...document, jobs: document.jobs.map(job => job.jobId === id ? markJobFailed(job, error, at, unknown) : job) }; },
  };
}

// 文件写锁同时保护任务、重复模板和单次提醒设置。
export function createFileWechatReminderStore(filePath: string): WechatReminderStore {
  return {
    async withDispatchLock(run) { return withReminderFileLock(filePath, "dispatch", run); },
    async list() { return (await readReminderDocument(filePath)).jobs; },
    async listRecurringSeries() { return (await readReminderDocument(filePath)).recurringSeries; },
    async snapshot() { return readReminderDocument(filePath); },
    async replaceEventReminders(writes) { await mutateReminderDocument(filePath,document => replaceEventReminders(document,writes)); },
    async upsertRecurringSeries(series, now) { await mutateReminderDocument(filePath, document => upsertSeries(document, series, now, buildWechatReminderJobs)); },
    async upsertRecurringInstanceReminder(seriesId, instanceId, settings) { await mutateReminderDocument(filePath, document => upsertInstanceReminder(document, seriesId, instanceId, settings)); },
    async materializeRecurringSeries(now) { await mutateReminderDocument(filePath, document => materializeSeries(document, now, buildWechatReminderJobs)); },
    async addMany(jobs) { await mutateReminderJobs(filePath, current => mergeJobs(current, jobs)); },
    async cancelForEvents(ids) { await mutateReminderDocument(filePath, document => cancelSeriesAndJobs(document, ids)); },
    async markSent(id) { await mutateReminderJobs(filePath, jobs => jobs.map(job => job.jobId === id ? markJobSent(job) : job)); },
    async markFailed(id, error, at, unknown) { await mutateReminderJobs(filePath, jobs => jobs.map(job => job.jobId === id ? markJobFailed(job, error, at, unknown) : job)); },
  };
}

// 关闭设置也落盘，保留已发送和结果未知的任务以防重发。
function replaceEventReminders(document:ReminderDocument,writes:EventReminderWrite[]):ReminderDocument {
  if(new Set(writes.map(write => write.eventId)).size !== writes.length)
    throw new Error("同一次提醒更新不能重复使用日程编号。");
  let next = cancelSeriesAndJobs(document,writes.map(write => write.eventId));
  const eventSettings = [...(next.eventSettings || [])];
  const jobs:WechatReminderJob[] = [];
  for(const {eventId,settings,jobs:replacement,seriesId} of writes){
    if(seriesId) next = upsertInstanceReminder(next,seriesId,eventId,settings);
    else eventSettings.push({eventId,...normalizeReminderSettings(settings)});
    const recordedTimes = new Set(next.jobs.filter(job => reminderMatchesEvent(job,eventId)).map(job => job.dueAt));
    jobs.push(...replacement.filter(job => !recordedTimes.has(job.dueAt)));
  }
  return {...next,jobs:mergeJobs(next.jobs,jobs),...(eventSettings.length && {eventSettings})};
}

// 兼容尚未记录单次设置的文件，遇到损坏字段停止写回。
function normalizeReminderDocument(jobs:unknown[],series:unknown,input:unknown):ReminderDocument {
  if(input !== undefined && !Array.isArray(input))throw new Error("单次提醒设置格式损坏，未更新队列。");
  const seen = new Set<string>();
  const eventSettings = input?.map((settings:unknown) => {
    if(!isRecord(settings) || !isNonEmptyString(settings.eventId) || seen.has(settings.eventId))
      throw new Error("单次提醒设置缺少有效的日程编号。");
    seen.add(settings.eventId);
    return {eventId:settings.eventId,...normalizeReminderSettings(settings)};
  });
  return {jobs:sanitizeJobs(jobs),recurringSeries:normalizeRecurringSeries(series),...(eventSettings?.length && {eventSettings})};
}

// 根据已创建的日程和提前量创建微信提醒任务。
export function buildWechatReminderJobs(event:FeishuCalendarEvent, leadMinutes:number[], options:{leadSource?:"explicit"|"at_start";includeAtStart?:boolean;timezone?:string}={}):WechatReminderJob[] {
  const leads = options.leadSource === "at_start" ? [0] : normalizeLeadMinutes(leadMinutes);
  if(options.includeAtStart && !leads.includes(0)) leads.push(0);
  const startAt = reminderStartAt(event.start,options.timezone);
  if (!Number.isFinite(startAt)) return [];

  return leads.map((lead) => ({
    jobId: `wechat-reminder:${event.id}:${event.start}:${lead}`,
    eventId: event.id,
    title: event.title,
    start: event.start,
    ...optionalReminderLocation(event),
    ...(options.timezone && {timezone:options.timezone}),
    leadMinutes: lead,
    ...formatLeadSource(lead,lead === 0 ? "at_start" : options.leadSource),
    dueAt: new Date(startAt - lead * 60_000).toISOString(),
    status: "pending",
  }));
}

// 归一化提醒提前量；默认只用 45 分钟，用户显式指定时才覆盖。
export function normalizeLeadMinutes(value: number | number[] | undefined, fallback: number[] = DEFAULT_WECHAT_REMINDER_LEAD_MINUTES): number[] {
  if (value === undefined) return normalizeLeadList(fallback);
  if (typeof value === "number") return value <= 0 ? [] : normalizeLeadList([value]);
  return normalizeLeadList(value);
}

// 发送所有到点且未发送的微信提醒；只有发送成功后才标记 sent。
export async function dispatchDueWechatReminders(input: DispatchWechatRemindersInput): Promise<{ ok: boolean; sent: number; failed: number }> {
  const previous = dispatchQueues.get(input.store) || Promise.resolve();
  const result = previous.then(() => input.store.withDispatchLock
    ? input.store.withDispatchLock(() => dispatchDueWechatRemindersOnce(input))
    : dispatchDueWechatRemindersOnce(input));
  const settled = result.then(() => undefined, () => undefined);
  dispatchQueues.set(input.store, settled);
  try {
    return await result;
  } finally {
    if (dispatchQueues.get(input.store) === settled) dispatchQueues.delete(input.store);
  }
}

// 每次发送前重读任务，跳过排队期间已发送、取消或延期的提醒。
async function dispatchDueWechatRemindersOnce(input: DispatchWechatRemindersInput): Promise<{ ok: boolean; sent: number; failed: number }> {
  const now = Date.parse(input.now);
  if (!Number.isFinite(now)) return { ok: false, sent: 0, failed: 0 };

  await input.store.materializeRecurringSeries?.(input.now);
  const due = (await input.store.list()).filter((job) => job.status !== "sent" && !job.occurrenceExpired && !job.deliveryUncertain && Date.parse(job.dueAt) <= now);
  let sent = 0;
  let failed = 0;
  for (const candidate of due) {
    const job = (await input.store.list()).find((current) => current.jobId === candidate.jobId);
    if (!job || job.deliveryUncertain || job.occurrenceExpired || (job.status !== "pending" && job.status !== "failed") || !(Date.parse(job.dueAt) <= now)) continue;
    const result = await input.delivery.deliver({
      key: job.jobId,
      mode: "wechat-reminder",
      message: formatWechatReminderMessage(job, input.now),
    });
    if (result.ok && result.mode === "dry-run") continue;
    if (result.ok) {
      await input.store.markSent(job.jobId);
      sent += 1;
    } else {
      const message = result.deliveryUncertain
        ? `发送结果未确认，已暂停自动重发，请核对微信记录。${result.message}` : result.message;
      await input.store.markFailed(job.jobId, message, input.now, result.deliveryUncertain);
      failed += 1;
    }
  }

  return { ok: failed === 0, sent, failed };
}

// 汇总提醒队列状态，供 Mac mini 巡检和 runbook 使用。
export async function inspectWechatReminderStatus(input: { store: WechatReminderStore; now: string }): Promise<WechatReminderStatusSummary> {
  const now = Date.parse(input.now);
  const jobs = await input.store.list();
  const unsent = jobs.filter((job) => job.status !== "sent");
  const due = Number.isFinite(now) ? unsent.filter((job) => Date.parse(job.dueAt) <= now).length : 0;
  const nextDueAt = unsent
    .map((job) => job.dueAt)
    .filter((dueAt) => Number.isFinite(Date.parse(dueAt)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];

  return {
    ok: Number.isFinite(now),
    total: jobs.length,
    pending: jobs.filter((job) => job.status === "pending").length,
    due,
    sent: jobs.filter((job) => job.status === "sent").length,
    failed: jobs.filter((job) => job.status === "failed").length,
    ...(nextDueAt ? { nextDueAt } : {}),
    failedJobs: jobs
      .filter((job) => job.status === "failed")
      .map((job) => ({
        jobId: job.jobId,
        title: job.title,
        dueAt: job.dueAt,
        ...(job.lastError ? { lastError: job.lastError } : {}),
        ...(job.lastAttemptAt ? { lastAttemptAt: job.lastAttemptAt } : {}),
      })),
  };
}

export function formatWechatReminderMessage(job: WechatReminderJob, now?: string): string {
  const title = job.title.replace(/\s+/gu, " ").trim();
  if (job.todo) return `提醒你，${title}`;
  const event = `「${title}」`;
  const location = job.location ? `，${/^(?:腾讯会议|飞书会议|Zoom|Teams|会议号)(?:\s|[：:]|$)/iu.test(job.location) ? job.location : `在${job.location}`}` : "";
  const remainingMinutes = readRemainingMinutes(job,now);
  if (job.snooze && remainingMinutes === 0) return `刚才说好再提醒你，${event}${location}`;
  if ((job.leadMinutes === 0 && !job.snooze) || remainingMinutes === 0) return `${event}要开始了${location}`;
  const clock = /^\d{4}-\d{2}-\d{2}[ T](\d{2}:\d{2})/u.exec(job.start)?.[1];
  return `${remainingMinutes ?? job.leadMinutes} 分钟后，${clock ?? ""}${event}${location}`;
}

// 只有真实地点或备注里的独立会议号可以放进提醒，备注正文仍留在日历。
function optionalReminderLocation(event: Pick<FeishuCalendarEvent,"location"|"notes">): { location?: string } {
  const location = event.location?.replace(/\s+/gu, " ").trim();
  if (location) return { location: [...location].slice(0, 160).join("") };
  const number = event.notes?.match(/(?:^|\n)[ \t]*(?:(腾讯会议|飞书会议|Zoom|Teams)[ \t]*)?会议号[：: ]+[ \t]*([\d][\d -]{3,24})[ \t]*(?:\n|$)/iu);
  return number ? { location: `${number[1] || "会议号"} ${number[2].trim()}` } : {};
}

// 已登记的绝对时间能够区分小时相同但时区不同的任务。
function readRemainingMinutes(job:WechatReminderJob,now:string|undefined):number|undefined {
  if (!now) return undefined;
  const startAt = job.snooze ? reminderStartAt(job.start,job.timezone) : reminderJobStartAt(job);
  const nowAt = Date.parse(now);
  if (!Number.isFinite(startAt) || !Number.isFinite(nowAt)) return undefined;
  return Math.max(0, Math.ceil((startAt - nowAt) / 60_000));
}

// 新模板损坏时明确失败，不能把持久数据当作空集合覆盖。
async function readReminderDocument(filePath: string): Promise<ReminderDocument> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    if (!isRecord(parsed) || !Array.isArray(parsed.jobs)) throw new Error("提醒队列文件结构损坏，未更新记录。");
    return normalizeReminderDocument(parsed.jobs,parsed.recurringSeries,parsed.eventSettings);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return { jobs: [], recurringSeries: [] };
    throw error;
  }
}

function mergeJobs(current: WechatReminderJob[], nextJobs: WechatReminderJob[]): WechatReminderJob[] {
  const byId = new Map(current.map((job) => [job.jobId, job]));
  for (const job of sanitizeJobs(nextJobs)) {
    if (!byId.has(job.jobId)) byId.set(job.jobId, job);
  }
  return sortJobs(dedupeActiveJobsByMessage([...byId.values()]));
}

// 普通任务更新也携带未修改的模板，避免发送回执覆盖并发新增的系列。
async function mutateReminderJobs(filePath: string, update: (jobs: WechatReminderJob[]) => WechatReminderJob[]) {
  await mutateReminderDocument(filePath, document => ({ ...document, jobs: update(document.jobs) }));
}

// 同一把write锁覆盖两个字段的读取、计算和写回。
async function mutateReminderDocument(filePath: string, update: (document: ReminderDocument) => ReminderDocument) {
  await withReminderFileLock(filePath, "write", async () => {
    const current = await readReminderDocument(filePath);
    const next = update(current);
    if (JSON.stringify(next) !== JSON.stringify(current)) await writeReminderDocument(filePath, next);
  });
}

// 采用带心跳和过期恢复的进程锁；发送锁与写入锁分开，发送期间仍可新增或取消提醒。
async function withReminderFileLock<T>(filePath: string, kind: "write" | "dispatch", run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(filePath), { recursive: true });
  const release = await lock(`${filePath}.${kind}`, {
    realpath: false,
    retries: { retries: 15, minTimeout: 100, maxTimeout: 1000 },
  });
  try {
    return await run();
  } finally {
    await release();
  }
}

// 同目录临时文件原子替换，读者不会看到写到一半的 JSON。
async function writeReminderDocument(filePath: string, document: ReminderDocument) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify(document, null, 2), "utf8");
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function sanitizeJobs(value: unknown[]): WechatReminderJob[] {
  return sortJobs(dedupeActiveJobsByMessage(value.map(normalizeJob).filter((job): job is WechatReminderJob => Boolean(job))));
}

function dedupeActiveJobsByMessage(jobs: WechatReminderJob[]): WechatReminderJob[] {
  const result: WechatReminderJob[] = [];
  const activeIndexByMessage = new Map<string, number>();
  for (const job of jobs) {
    if (job.status === "sent") {
      result.push(job);
      continue;
    }
    const key = reminderMessageKey(job);
    const existingIndex = activeIndexByMessage.get(key);
    if (existingIndex !== undefined) {
      // 同内容的新增任务不能覆盖未知结果标记后重新发送。
      if (!result[existingIndex].deliveryUncertain) result[existingIndex] = job;
    } else {
      activeIndexByMessage.set(key, result.length);
      result.push(job);
    }
  }
  return result;
}

function reminderMessageKey(job: WechatReminderJob): string {
  if (job.todo) return job.jobId;
  if (job.snooze) return job.jobId;
  return [job.title.trim(), job.start.trim(), job.leadMinutes].join("\n");
}

function sortJobs(jobs: WechatReminderJob[]): WechatReminderJob[] {
  return jobs.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
}

function normalizeJob(value: unknown): WechatReminderJob | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.jobId) || !isNonEmptyString(value.eventId) || !isNonEmptyString(value.title)) return null;
  if (!isNonEmptyString(value.start) || !isNonEmptyString(value.dueAt) || !isValidStoredLeadMinute(value.leadMinutes, value.leadSource)) return null;
  const snooze = value.snooze;
  if (snooze !== undefined && (!isRecord(snooze) || !["receiptId", "calendarId", "bindingId", "epoch"].every(key => isNonEmptyString(snooze[key])))) return null;
  const todo = value.todo;
  if (todo !== undefined && (!isRecord(todo) || value.eventId !== todo.seedId || !value.eventId.startsWith('seed_') ||
      !isNonEmptyString(todo.bindingId) || !isNonEmptyString(todo.epoch) || snooze !== undefined ||
      value.leadMinutes !== 0 || value.leadSource !== 'at_start')) return null;
  const migratedDefault = migrateLegacyDefaultLead(value);
  if (!migratedDefault && Number(value.leadMinutes) !== DEFAULT_WECHAT_REMINDER_LEAD_MINUTES[0] && value.leadSource !== "explicit" && value.leadSource !== "at_start") return null;
  const leadMinutes = migratedDefault?.leadMinutes ?? Number(value.leadMinutes);
  return {
    jobId: migratedDefault?.jobId ?? value.jobId,
    eventId: value.eventId,
    title: value.title,
    start: value.start,
    ...optionalReminderLocation({ location: typeof value.location === "string" ? value.location : undefined }),
    ...(snooze && { snooze: { receiptId: String(snooze.receiptId), calendarId: String(snooze.calendarId), bindingId: String(snooze.bindingId), epoch: String(snooze.epoch) } }),
    ...(todo && { todo: { seedId: value.eventId, bindingId: String(todo.bindingId), epoch: String(todo.epoch) } }),
    ...(isNonEmptyString(value.timezone) && {timezone:value.timezone}),
    leadMinutes,
    ...(value.leadSource === "explicit" || value.leadSource === "at_start" ? { leadSource: value.leadSource as "explicit" | "at_start" } : {}),
    dueAt: migratedDefault?.dueAt ?? value.dueAt,
    status: value.status === "sent" || value.status === "failed" ? value.status : "pending",
    ...(value.deliveryUncertain === true ? { deliveryUncertain: true } : {}),
    ...(isNonEmptyString(value.recurringSeriesId) ? { recurringSeriesId: value.recurringSeriesId } : {}),
    ...(isNonEmptyString(value.parentSeriesId) ? { parentSeriesId: value.parentSeriesId } : {}),
    ...(isNonEmptyString(value.occurrenceStart) ? { occurrenceStart: value.occurrenceStart } : {}),
    ...(value.occurrenceExpired === true ? { occurrenceExpired: true } : {}),
    ...(isNonEmptyString(value.lastError) ? { lastError: value.lastError } : {}),
    ...(isNonEmptyString(value.lastAttemptAt) ? { lastAttemptAt: value.lastAttemptAt } : {}),
  };
}

function migrateLegacyDefaultLead(value: Record<string, unknown>): { jobId: string; leadMinutes: number; dueAt: string } | null {
  if (value.leadSource === "explicit" || value.leadSource === "at_start") return null;
  if (!LEGACY_DEFAULT_WECHAT_REMINDER_LEAD_MINUTES.includes(Number(value.leadMinutes))) return null;
  const leadMinutes = DEFAULT_WECHAT_REMINDER_LEAD_MINUTES[0];
  const startAt = reminderStartAt(String(value.start));
  if (!Number.isFinite(startAt)) return null;
  return {
    jobId: `wechat-reminder:${value.eventId}:${value.start}:${leadMinutes}`,
    leadMinutes,
    dueAt: new Date(startAt - leadMinutes * 60_000).toISOString(),
  };
}

function normalizeLeadList(values: number[]): number[] {
  return [...new Set(values.filter(isValidLeadMinute))].sort((a, b) => b - a).slice(0, 3);
}

function isValidLeadMinute(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) <= 24 * 60;
}

function isValidStoredLeadMinute(value: unknown, leadSource: unknown): value is number {
  if (Number(value) === 0 && leadSource === "at_start") return true;
  return isValidLeadMinute(value);
}

function formatLeadSource(lead: number, leadSource: "explicit" | "at_start" | undefined): { leadSource?: "explicit" | "at_start" } {
  if (leadSource === "at_start") return { leadSource: "at_start" };
  if (leadSource === "explicit") return { leadSource: "explicit" };
  // 新任务的非内置提前量也可能来自产品配置，必须与未标记的旧队列区分。
  if (lead !== DEFAULT_WECHAT_REMINDER_LEAD_MINUTES[0]) return { leadSource: "explicit" };
  return {};
}

function markJobSent(job: WechatReminderJob): WechatReminderJob {
  const { lastError, lastAttemptAt, deliveryUncertain, ...rest } = job;
  void deliveryUncertain;
  void lastError;
  void lastAttemptAt;
  return { ...rest, status: "sent" };
}

function markJobFailed(job: WechatReminderJob, error: string, attemptedAt: string, deliveryUncertain?: boolean): WechatReminderJob {
  const { deliveryUncertain: previousUncertain, ...rest } = job;
  void previousUncertain;
  return {
    ...rest,
    status: "failed",
    lastError: error || "微信发送失败",
    lastAttemptAt: attemptedAt,
    ...(deliveryUncertain === true ? { deliveryUncertain: true } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
