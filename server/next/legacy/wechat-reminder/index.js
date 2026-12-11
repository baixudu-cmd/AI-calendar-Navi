// 微信提醒任务队列：只基于已知日程登记本地任务，不扫描飞书日历。
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { lock } from "proper-lockfile";
import { formatCalendarEventLine } from "../reply/event-format.js";
import { normalizeRecurringSeries, normalizeReminderSettings, upsertSeries, upsertInstanceReminder, materializeSeries, cancelSeriesAndJobs } from "./recurring-series.js";
import { reminderMatchesEvent } from "./event-reference.js";
import { reminderJobStartAt, reminderStartAt } from "./local-clock.js";
export const DEFAULT_WECHAT_REMINDER_LEAD_MINUTES = [45];
const LEGACY_DEFAULT_WECHAT_REMINDER_LEAD_MINUTES = [40];
const dispatchQueues = new WeakMap();
// 内存和文件实现共用同一份jobs与模板合同，外部拿到的快照互不共享引用。
export function createMemoryWechatReminderStore(initialJobs = [], initialSeries = [], initialEventSettings) {
    let document = normalizeReminderDocument(initialJobs, initialSeries, initialEventSettings);
    return {
        async list() { return structuredClone(document.jobs); },
        async listRecurringSeries() { return structuredClone(document.recurringSeries); },
        async snapshot() { return structuredClone(document); },
        async replaceEventReminders(writes) { document = replaceEventReminders(document, writes); },
        async upsertRecurringSeries(series, now) { document = upsertSeries(document, series, now, buildWechatReminderJobs); },
        async upsertRecurringInstanceReminder(seriesId, instanceId, settings) { document = upsertInstanceReminder(document, seriesId, instanceId, settings); },
        async materializeRecurringSeries(now) { document = materializeSeries(document, now, buildWechatReminderJobs); },
        async addMany(jobs) { document = { ...document, jobs: mergeJobs(document.jobs, jobs) }; },
        async cancelForEvents(ids) { document = cancelSeriesAndJobs(document, ids); },
        async markSent(id) { document = { ...document, jobs: document.jobs.map(job => job.jobId === id ? markJobSent(job) : job) }; },
        async markFailed(id, error, at, unknown) { document = { ...document, jobs: document.jobs.map(job => job.jobId === id ? markJobFailed(job, error, at, unknown) : job) }; },
    };
}
// 文件写锁同时保护任务、重复模板和日程的提醒设置。
export function createFileWechatReminderStore(filePath) {
    return {
        async withDispatchLock(run) { return withReminderFileLock(filePath, "dispatch", run); },
        async list() { return (await readReminderDocument(filePath)).jobs; },
        async listRecurringSeries() { return (await readReminderDocument(filePath)).recurringSeries; },
        async snapshot() { return readReminderDocument(filePath); },
        async replaceEventReminders(writes) { await mutateReminderDocument(filePath, document => replaceEventReminders(document, writes)); },
        async upsertRecurringSeries(series, now) { await mutateReminderDocument(filePath, document => upsertSeries(document, series, now, buildWechatReminderJobs)); },
        async upsertRecurringInstanceReminder(seriesId, instanceId, settings) { await mutateReminderDocument(filePath, document => upsertInstanceReminder(document, seriesId, instanceId, settings)); },
        async materializeRecurringSeries(now) { await mutateReminderDocument(filePath, document => materializeSeries(document, now, buildWechatReminderJobs)); },
        async addMany(jobs) { await mutateReminderJobs(filePath, current => mergeJobs(current, jobs)); },
        async cancelForEvents(ids) { await mutateReminderDocument(filePath, document => cancelSeriesAndJobs(document, ids)); },
        async markSent(id) { await mutateReminderJobs(filePath, jobs => jobs.map(job => job.jobId === id ? markJobSent(job) : job)); },
        async markFailed(id, error, at, unknown) { await mutateReminderJobs(filePath, jobs => jobs.map(job => job.jobId === id ? markJobFailed(job, error, at, unknown) : job)); },
    };
}
// 完整保存单次配置和新任务，也记住明确取消的设置。旧发送记录只用于避免重复发送。
function replaceEventReminders(document, writes) {
    if (new Set(writes.map(write => write.eventId)).size !== writes.length)
        throw new Error("同一次提醒更新不能重复使用日程编号。");
    let next = cancelSeriesAndJobs(document, writes.map(write => write.eventId));
    const eventSettings = [...(next.eventSettings || [])];
    const jobs = [];
    for (const { eventId, settings, jobs: replacement, seriesId } of writes) {
        if (seriesId)
            next = upsertInstanceReminder(next, seriesId, eventId, settings);
        else
            eventSettings.push({ eventId, ...normalizeReminderSettings(settings) });
        const recordedTimes = new Set(next.jobs.filter(job => reminderMatchesEvent(job, eventId)).map(job => job.dueAt));
        jobs.push(...replacement.filter(job => !recordedTimes.has(job.dueAt)));
    }
    return { ...next, jobs: mergeJobs(next.jobs, jobs), ...(eventSettings.length ? { eventSettings } : {}) };
}
// 旧队列只有任务和重复模板，单次提醒设置缺省时继续沿用旧记录。
function normalizeReminderDocument(jobs, series, input) {
    if (input !== undefined && !Array.isArray(input))
        throw new Error("单次提醒设置格式损坏，未更新队列。");
    const seen = new Set();
    const eventSettings = input?.map(settings => {
        if (!isRecord(settings) || !isNonEmptyString(settings.eventId) || seen.has(settings.eventId))
            throw new Error("单次提醒设置缺少有效的日程编号。");
        seen.add(settings.eventId);
        return { eventId: settings.eventId, ...normalizeReminderSettings(settings) };
    });
    return { jobs: sanitizeJobs(jobs), recurringSeries: normalizeRecurringSeries(series), ...(eventSettings?.length ? { eventSettings } : {}) };
}
// 根据已创建的日程和提前量创建微信提醒任务。
export function buildWechatReminderJobs(event, leadMinutes, options = {}) {
    const leads = options.leadSource === "at_start" ? [0] : normalizeLeadMinutes(leadMinutes);
    if (options.includeAtStart && !leads.includes(0))
        leads.push(0);
    const startAt = reminderStartAt(event.start, options.timezone);
    if (!Number.isFinite(startAt))
        return [];
    return leads.map((lead) => ({
        jobId: `wechat-reminder:${event.id}:${event.start}:${lead}`,
        eventId: event.id,
        title: event.title,
        start: event.start,
        ...(options.timezone ? { timezone: options.timezone } : {}),
        leadMinutes: lead,
        ...formatLeadSource(lead, lead === 0 ? "at_start" : options.leadSource),
        dueAt: new Date(startAt - lead * 60_000).toISOString(),
        status: "pending",
    }));
}
// 归一化提醒提前量；默认只用 45 分钟，用户显式指定时才覆盖。
export function normalizeLeadMinutes(value, fallback = DEFAULT_WECHAT_REMINDER_LEAD_MINUTES) {
    if (value === undefined)
        return normalizeLeadList(fallback);
    if (typeof value === "number")
        return value <= 0 ? [] : normalizeLeadList([value]);
    return normalizeLeadList(value);
}
// 发送所有到点且未发送的微信提醒；只有发送成功后才标记 sent。
export async function dispatchDueWechatReminders(input) {
    const previous = dispatchQueues.get(input.store) || Promise.resolve();
    const result = previous.then(() => input.store.withDispatchLock
        ? input.store.withDispatchLock(() => dispatchDueWechatRemindersOnce(input))
        : dispatchDueWechatRemindersOnce(input));
    const settled = result.then(() => undefined, () => undefined);
    dispatchQueues.set(input.store, settled);
    try {
        return await result;
    }
    finally {
        if (dispatchQueues.get(input.store) === settled)
            dispatchQueues.delete(input.store);
    }
}
// 每次发送前重读任务，跳过排队期间已发送、取消或延期的提醒。
async function dispatchDueWechatRemindersOnce(input) {
    const now = Date.parse(input.now);
    if (!Number.isFinite(now))
        return { ok: false, sent: 0, failed: 0 };
    await input.store.materializeRecurringSeries?.(input.now);
    const due = (await input.store.list()).filter((job) => job.status !== "sent" && !job.occurrenceExpired && !job.deliveryUncertain && Date.parse(job.dueAt) <= now);
    let sent = 0;
    let failed = 0;
    for (const candidate of due) {
        const job = (await input.store.list()).find((current) => current.jobId === candidate.jobId);
        if (!job || job.deliveryUncertain || job.occurrenceExpired || (job.status !== "pending" && job.status !== "failed") || !(Date.parse(job.dueAt) <= now))
            continue;
        const result = await input.delivery.deliver({
            key: job.jobId,
            mode: "wechat-reminder",
            message: formatWechatReminderMessage(job, input.now),
        });
        if (result.ok && result.mode === "dry-run")
            continue;
        if (result.ok) {
            await input.store.markSent(job.jobId);
            sent += 1;
        }
        else {
            const message = result.deliveryUncertain
                ? `发送结果未确认，已暂停自动重发，请核对微信记录。${result.message}` : result.message;
            await input.store.markFailed(job.jobId, message, input.now, result.deliveryUncertain);
            failed += 1;
        }
    }
    return { ok: failed === 0, sent, failed };
}
// 汇总提醒队列状态，供 Mac mini 巡检和 runbook 使用。
export async function inspectWechatReminderStatus(input) {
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
export function formatWechatReminderMessage(job, now) {
    const eventLine = formatCalendarEventLine({ id: job.eventId, title: job.title, start: job.start }, 0).replace(/^0\. /, "");
    const remainingMinutes = readRemainingMinutes(job, now);
    if (job.leadMinutes === 0 || remainingMinutes === 0)
        return `微信提醒｜到时间了\n${eventLine}`;
    return `微信提醒｜还有 ${remainingMinutes ?? job.leadMinutes} 分钟\n${eventLine}`;
}
function readRemainingMinutes(job, now) {
    if (!now)
        return undefined;
    const startAt = reminderJobStartAt(job);
    const nowAt = Date.parse(now);
    if (!Number.isFinite(startAt) || !Number.isFinite(nowAt))
        return undefined;
    return Math.max(0, Math.ceil((startAt - nowAt) / 60_000));
}
// 新模板损坏时明确失败，不能把持久数据当作空集合覆盖。
async function readReminderDocument(filePath) {
    try {
        const parsed = JSON.parse(await readFile(filePath, "utf8"));
        if (!isRecord(parsed) || !Array.isArray(parsed.jobs))
            throw new Error("提醒队列文件结构损坏，未更新记录。");
        return normalizeReminderDocument(parsed.jobs, parsed.recurringSeries, parsed.eventSettings);
    }
    catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (code === "ENOENT")
            return { jobs: [], recurringSeries: [] };
        throw error;
    }
}
function mergeJobs(current, nextJobs) {
    const byId = new Map(current.map((job) => [job.jobId, job]));
    for (const job of sanitizeJobs(nextJobs)) {
        if (!byId.has(job.jobId))
            byId.set(job.jobId, job);
    }
    return sortJobs(dedupeActiveJobsByMessage([...byId.values()]));
}
// 普通任务更新也携带未修改的模板，避免发送回执覆盖并发新增的系列。
async function mutateReminderJobs(filePath, update) {
    await mutateReminderDocument(filePath, document => ({ ...document, jobs: update(document.jobs) }));
}
// 同一把写锁覆盖提醒文档的读取、计算和写回。
async function mutateReminderDocument(filePath, update) {
    await withReminderFileLock(filePath, "write", async () => {
        const current = await readReminderDocument(filePath);
        const next = update(current);
        if (JSON.stringify(next) !== JSON.stringify(current))
            await writeReminderDocument(filePath, next);
    });
}
// 采用带心跳和过期恢复的进程锁；发送锁与写入锁分开，发送期间仍可新增或取消提醒。
async function withReminderFileLock(filePath, kind, run) {
    await mkdir(dirname(filePath), { recursive: true });
    const release = await lock(`${filePath}.${kind}`, {
        realpath: false,
        retries: { retries: 15, minTimeout: 100, maxTimeout: 1000 },
    });
    try {
        return await run();
    }
    finally {
        await release();
    }
}
// 同目录临时文件原子替换，读者不会看到写到一半的 JSON。
async function writeReminderDocument(filePath, document) {
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporaryPath, JSON.stringify(document, null, 2), "utf8");
        await rename(temporaryPath, filePath);
    }
    finally {
        await rm(temporaryPath, { force: true });
    }
}
function sanitizeJobs(value) {
    return sortJobs(dedupeActiveJobsByMessage(value.map(normalizeJob).filter((job) => Boolean(job))));
}
function dedupeActiveJobsByMessage(jobs) {
    const result = [];
    const activeIndexByMessage = new Map();
    for (const job of jobs) {
        if (job.status === "sent") {
            result.push(job);
            continue;
        }
        const key = reminderMessageKey(job);
        const existingIndex = activeIndexByMessage.get(key);
        if (existingIndex !== undefined) {
            // 同内容的新增任务不能覆盖未知结果标记后重新发送。
            if (!result[existingIndex].deliveryUncertain)
                result[existingIndex] = job;
        }
        else {
            activeIndexByMessage.set(key, result.length);
            result.push(job);
        }
    }
    return result;
}
function reminderMessageKey(job) {
    return [job.title.trim(), job.start.trim(), job.leadMinutes].join("\n");
}
function sortJobs(jobs) {
    return jobs.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
}
function normalizeJob(value) {
    if (!isRecord(value))
        return null;
    if (!isNonEmptyString(value.jobId) || !isNonEmptyString(value.eventId) || !isNonEmptyString(value.title))
        return null;
    if (!isNonEmptyString(value.start) || !isNonEmptyString(value.dueAt) || !isValidStoredLeadMinute(value.leadMinutes, value.leadSource))
        return null;
    const migratedDefault = migrateLegacyDefaultLead(value);
    if (!migratedDefault && Number(value.leadMinutes) !== DEFAULT_WECHAT_REMINDER_LEAD_MINUTES[0] && value.leadSource !== "explicit" && value.leadSource !== "at_start")
        return null;
    const leadMinutes = migratedDefault?.leadMinutes ?? Number(value.leadMinutes);
    return {
        jobId: migratedDefault?.jobId ?? value.jobId,
        eventId: value.eventId,
        title: value.title,
        start: value.start,
        ...(isNonEmptyString(value.timezone) ? { timezone: value.timezone } : {}),
        leadMinutes,
        ...(value.leadSource === "explicit" || value.leadSource === "at_start" ? { leadSource: value.leadSource } : {}),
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
function migrateLegacyDefaultLead(value) {
    if (value.leadSource === "explicit" || value.leadSource === "at_start")
        return null;
    if (!LEGACY_DEFAULT_WECHAT_REMINDER_LEAD_MINUTES.includes(Number(value.leadMinutes)))
        return null;
    const leadMinutes = DEFAULT_WECHAT_REMINDER_LEAD_MINUTES[0];
    const startAt = reminderStartAt(String(value.start));
    if (!Number.isFinite(startAt))
        return null;
    return {
        jobId: `wechat-reminder:${value.eventId}:${value.start}:${leadMinutes}`,
        leadMinutes,
        dueAt: new Date(startAt - leadMinutes * 60_000).toISOString(),
    };
}
function normalizeLeadList(values) {
    return [...new Set(values.filter(isValidLeadMinute))].sort((a, b) => b - a).slice(0, 3);
}
function isValidLeadMinute(value) {
    return Number.isInteger(value) && Number(value) > 0 && Number(value) <= 24 * 60;
}
function isValidStoredLeadMinute(value, leadSource) {
    if (Number(value) === 0 && leadSource === "at_start")
        return true;
    return isValidLeadMinute(value);
}
function formatLeadSource(lead, leadSource) {
    if (leadSource === "at_start")
        return { leadSource: "at_start" };
    if (leadSource === "explicit")
        return { leadSource: "explicit" };
    // 新任务的非内置提前量也可能来自产品配置，必须与未标记的旧队列区分。
    if (lead !== DEFAULT_WECHAT_REMINDER_LEAD_MINUTES[0])
        return { leadSource: "explicit" };
    return {};
}
function markJobSent(job) {
    const { lastError, lastAttemptAt, deliveryUncertain, ...rest } = job;
    void deliveryUncertain;
    void lastError;
    void lastAttemptAt;
    return { ...rest, status: "sent" };
}
function markJobFailed(job, error, attemptedAt, deliveryUncertain) {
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
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
