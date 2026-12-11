// 每日记忆整理：只处理日程助手自身记录，生成本地只读长期记忆。
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { lock } from "proper-lockfile";
// 创建内存 store，供单元测试和本地 dry-run 使用。
export function createMemoryMemoryDreamStore(initialSnapshot) {
    let snapshot = normalizeSnapshot(initialSnapshot || {});
    return {
        async load() {
            return cloneSnapshot(snapshot);
        },
        async save(nextSnapshot) {
            snapshot = normalizeSnapshot(nextSnapshot);
        },
        async update(transform) {
            snapshot = normalizeSnapshot(transform(cloneSnapshot(snapshot)));
            return cloneSnapshot(snapshot);
        },
        async addObservation(observation) {
            const stored = normalizeObservation(observation);
            snapshot = normalizeSnapshot({
                ...snapshot,
                observations: [...snapshot.observations, stored].slice(-500),
            });
            return structuredClone(stored);
        },
    };
}
// 创建文件 store，供 shadow server 和每日定时任务共享。
export function createFileMemoryDreamStore(filePath) {
    return {
        async load() {
            return readSnapshot(filePath);
        },
        async save(snapshot) {
            await withFileLock(filePath, async () => {
                await writeSnapshot(filePath, snapshot);
            });
        },
        async update(transform) {
            return withFileLock(filePath, async () => {
                const next = normalizeSnapshot(transform(await readSnapshot(filePath)));
                await writeSnapshot(filePath, next);
                return next;
            });
        },
        async addObservation(observation) {
            return withFileLock(filePath, async () => {
                const snapshot = await readSnapshot(filePath);
                const stored = normalizeObservation(observation);
                const next = normalizeSnapshot({
                    ...snapshot,
                    observations: [...snapshot.observations, stored].slice(-500),
                });
                await writeSnapshot(filePath, next);
                return stored;
            });
        },
    };
}
// 运行一次“做梦”整理；只生成本地记忆条目，不写日历、不发消息。
export async function consolidateMemoryDream(input) {
    const now = input.now || new Date().toISOString();
    const since = input.since || hoursBefore(now, 24);
    // 先读取 Seed，避免持有记忆锁等待其他 store；随后在锁内读取最新记忆并整理。
    const seedItems = input.seedStore ? await input.seedStore.list() : [];
    const transform = (snapshot) => buildConsolidatedSnapshot(snapshot, seedItems, now, since);
    let next;
    if (input.store.update) {
        next = await input.store.update(transform);
    }
    else {
        next = transform(await input.store.load());
        await input.store.save(next);
    }
    return { ok: true, now, since, observationCount: next.dreamRuns.at(-1).observationCount, entries: next.entries };
}
// 基于锁内的最新快照生成条目和运行记录，不执行额外文件或外部调用。
function buildConsolidatedSnapshot(snapshot, seedItems, now, since) {
    const recentObservations = snapshot.observations.filter((observation) => isWithinWindow(observation.observedAt, since, now));
    const candidates = [
        ...buildInteractionEntries(recentObservations, now),
        ...buildReflectionEntries(recentObservations, now),
        ...seedItems.map((item) => createEntry({
            kind: "pending_note",
            summary: `待推进：${item.title}`,
            sourceIds: [item.seedId],
            confidence: 0.9,
            status: "candidate",
            reinforcementCount: 1,
            firstSeenAt: item.createdAt || now,
            lastSeenAt: now,
            updatedAt: now,
        })),
        // 搁置事项继续保留记忆，但本轮不再生成新的排程候选。
        ...seedItems.filter((item) => item.status !== "shelved").map((item) => createEntry({
            kind: "schedule_candidate",
            summary: `排程候选：${item.title}`,
            sourceIds: [item.seedId],
            metadata: buildSeedScheduleMetadata(item),
            confidence: 0.72,
            status: "candidate",
            reinforcementCount: 1,
            firstSeenAt: item.createdAt || now,
            lastSeenAt: now,
            updatedAt: now,
        })),
    ];
    const entries = mergeEntries(snapshot.entries, candidates, now);
    const run = {
        runId: `dream_${compactTimestamp(now)}`,
        ranAt: now,
        since,
        observationCount: recentObservations.length,
        entryCount: entries.length,
    };
    return {
        observations: snapshot.observations,
        entries,
        dreamRuns: [...snapshot.dreamRuns, run].slice(-30),
    };
}
// 生成 CLI 汇报，保持定时日志短而可读。
export function formatMemoryDreamReport(result) {
    return [
        "Memory dream: passed",
        `Since: ${result.since}`,
        `Now: ${result.now}`,
        `Observations: ${result.observationCount}`,
        `Entries: ${result.entries.length}`,
    ].join("\n");
}
function buildInteractionEntries(observations, now) {
    const groups = new Map();
    for (const observation of observations) {
        if (!observation.ok)
            continue;
        if (!isUsefulActionType(observation.actionType))
            continue;
        groups.set(observation.actionType, [...(groups.get(observation.actionType) || []), observation]);
    }
    return [...groups.entries()].map(([actionType, items]) => {
        const firstSeenAt = items.map((item) => item.observedAt).sort()[0] || now;
        const lastSeenAt = items.map((item) => item.observedAt).sort().at(-1) || now;
        return createEntry({
            kind: "interaction_history",
            summary: `最近成功处理：${actionType}`,
            sourceIds: items.map((item) => item.id),
            confidence: 0.75,
            status: items.length >= 2 ? "stable" : "candidate",
            reinforcementCount: items.length,
            firstSeenAt,
            lastSeenAt,
            updatedAt: now,
        });
    });
}
function buildReflectionEntries(observations, now) {
    const successful = observations.filter((observation) => observation.ok && isUsefulActionType(observation.actionType));
    return [
        ...buildRecurringPatternEntries(successful, now),
        ...buildCorrectionSignalEntries(successful, now),
        ...buildSchedulePreferenceEntries(successful, now),
    ];
}
function buildRecurringPatternEntries(observations, now) {
    const groups = new Map();
    for (const observation of observations) {
        groups.set(observation.actionType, [...(groups.get(observation.actionType) || []), observation]);
    }
    return [...groups.entries()].flatMap(([actionType, items]) => {
        if (items.length < 2)
            return [];
        return [
            createEntry({
                kind: "recurring_pattern",
                summary: `重复模式：近期多次成功处理 ${actionType}`,
                sourceIds: items.map((item) => item.id),
                confidence: 0.8,
                status: "stable",
                reinforcementCount: items.length,
                firstSeenAt: items.map((item) => item.observedAt).sort()[0] || now,
                lastSeenAt: items.map((item) => item.observedAt).sort().at(-1) || now,
                updatedAt: now,
            }),
        ];
    });
}
function buildCorrectionSignalEntries(observations, now) {
    const items = observations.filter((observation) => observation.actionType === "update_event");
    const scheduleItems = observations.filter((observation) => observation.scheduleFeedback);
    const entries = [];
    if (items.length > 0) {
        entries.push(createEntry({
            kind: "correction_signal",
            summary: "纠错信号：用户近期修改过已锁定日程",
            sourceIds: items.map((item) => item.id),
            confidence: 0.65,
            status: items.length >= 2 ? "stable" : "candidate",
            reinforcementCount: items.length,
            firstSeenAt: items.map((item) => item.observedAt).sort()[0] || now,
            lastSeenAt: items.map((item) => item.observedAt).sort().at(-1) || now,
            updatedAt: now,
        }));
    }
    if (scheduleItems.length > 0) {
        entries.push(createEntry({
            kind: "correction_signal",
            summary: "纠错信号：用户调整过排程推荐",
            sourceIds: scheduleItems.map((item) => item.id),
            metadata: scheduleFeedbackMetadata(scheduleItems),
            confidence: 0.68,
            status: scheduleItems.length >= 2 ? "stable" : "candidate",
            reinforcementCount: scheduleItems.length,
            firstSeenAt: scheduleItems.map((item) => item.observedAt).sort()[0] || now,
            lastSeenAt: scheduleItems.map((item) => item.observedAt).sort().at(-1) || now,
            updatedAt: now,
        }));
    }
    return entries;
}
function scheduleFeedbackMetadata(observations) {
    const targetDates = uniqueStrings(observations.map((item) => item.scheduleFeedback?.targetDate).filter((date) => Boolean(date)));
    return normalizeEntryMetadata({
        ...(targetDates.length === 1 ? { targetDate: targetDates[0] } : {}),
        preferredStartTimes: uniqueStrings(observations.flatMap((item) => item.scheduleFeedback?.preferredStartTimes || [])),
        preferredReminderMinutes: uniqueNumbers(observations.flatMap((item) => item.scheduleFeedback?.preferredReminderMinutes || [])),
        preferredWindows: uniqueWindows(observations.flatMap((item) => item.scheduleFeedback?.preferredWindows || [])),
        reasonCodes: uniqueReasonCodes(observations.flatMap((item) => item.scheduleFeedback?.reasonCodes || [])),
    });
}
function buildSchedulePreferenceEntries(observations, now) {
    const groups = new Map();
    for (const observation of observations) {
        if (observation.actionType !== "create_event" && observation.actionType !== "create_events")
            continue;
        for (const startTime of readObservationStartTimes(observation)) {
            groups.set(startTime, [...(groups.get(startTime) || []), observation]);
        }
    }
    return [...groups.entries()].flatMap(([startTime, items]) => {
        if (items.length < 2)
            return [];
        return [
            createEntry({
                kind: "preference_candidate",
                summary: `历史观察：多次安排在 ${startTime}，尚未确认偏好`,
                metadata: { reasonCodes: ["historical_observation"] },
                sourceIds: items.map((item) => item.id),
                confidence: 0.7,
                status: "candidate",
                reinforcementCount: items.length,
                firstSeenAt: items.map((item) => item.observedAt).sort()[0] || now,
                lastSeenAt: items.map((item) => item.observedAt).sort().at(-1) || now,
                updatedAt: now,
            }),
        ];
    });
}
function mergeEntries(existing, candidates, now) {
    const byId = new Map(existing.map((entry) => [entry.id, markStaleIfUnused(entry, now)]));
    for (const candidate of candidates) {
        const current = byId.get(candidate.id);
        if (!current) {
            byId.set(candidate.id, candidate);
            continue;
        }
        const reinforcementCount = Math.max(current.reinforcementCount, 0) + Math.max(candidate.reinforcementCount, 1);
        byId.set(candidate.id, {
            ...current,
            sourceIds: uniqueStrings([...current.sourceIds, ...candidate.sourceIds]),
            metadata: mergeEntryMetadata(current.metadata, candidate.metadata),
            confidence: Math.max(current.confidence, candidate.confidence),
            status: candidate.metadata?.reasonCodes?.includes("historical_observation") && current.status !== "rejected" ? "candidate" : mergeEntryStatus(current.status, candidate.status, reinforcementCount),
            reinforcementCount,
            firstSeenAt: minDateText(current.firstSeenAt, candidate.firstSeenAt),
            lastSeenAt: maxDateText(current.lastSeenAt, candidate.lastSeenAt),
            updatedAt: now,
        });
    }
    return [...byId.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.summary.localeCompare(b.summary));
}
function createEntry(input) {
    const { metadata: rawMetadata, ...entry } = input;
    const metadata = normalizeEntryMetadata(rawMetadata);
    return {
        id: `mem_${entry.kind}_${stableHash(entry.summary)}`,
        ...entry,
        sourceIds: uniqueStrings(entry.sourceIds),
        ...(metadata ? { metadata } : {}),
    };
}
function markStaleIfUnused(entry, now) {
    if (entry.status === "rejected")
        return entry;
    const lastSeen = Date.parse(entry.lastSeenAt);
    const current = Date.parse(now);
    if (!Number.isFinite(lastSeen) || !Number.isFinite(current))
        return entry;
    const daysSinceLastSeen = (current - lastSeen) / (24 * 60 * 60 * 1000);
    if (daysSinceLastSeen < 30)
        return entry;
    return { ...entry, status: "stale", updatedAt: now };
}
function mergeEntryStatus(currentStatus, candidateStatus, reinforcementCount) {
    if (currentStatus === "rejected")
        return "rejected";
    if (candidateStatus === "stable" || reinforcementCount >= 2)
        return "stable";
    return candidateStatus === "stale" ? "candidate" : candidateStatus;
}
// 只校验磁盘根结构，内存部分初始化仍由原归一化函数处理；读取失败不进入写回。
async function readSnapshot(filePath) {
    try {
        const parsed = JSON.parse(await readFile(filePath, "utf8"));
        if (!isRecord(parsed) || !Array.isArray(parsed.observations) || !Array.isArray(parsed.entries) || !Array.isArray(parsed.dreamRuns)) {
            throw new Error("磁盘结构无效");
        }
        return normalizeSnapshot(parsed);
    }
    catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (code === "ENOENT")
            return emptySnapshot();
        throw new Error("Memory Dream 文件读取失败，未更新记录。");
    }
}
// 独占创建私有临时文件再原子替换，失败时保留原快照。
async function writeSnapshot(filePath, snapshot) {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
        await writeFile(tempPath, JSON.stringify(normalizeSnapshot(snapshot), null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(tempPath, filePath);
    }
    finally {
        await rm(tempPath, { force: true });
    }
}
// 沿用原锁路径，增加心跳与过期恢复；整个读改写必须在锁内完成。
async function withFileLock(filePath, action) {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const release = await lock(filePath, {
        realpath: false,
        retries: { retries: 15, minTimeout: 100, maxTimeout: 1000 },
    });
    try {
        return await action();
    }
    finally {
        await release();
    }
}
function normalizeSnapshot(value) {
    if (!isRecord(value))
        return emptySnapshot();
    return {
        observations: Array.isArray(value.observations)
            ? value.observations.map(normalizeObservation).filter(Boolean)
            : [],
        entries: Array.isArray(value.entries) ? value.entries.map(normalizeEntry).filter((entry) => Boolean(entry)) : [],
        dreamRuns: Array.isArray(value.dreamRuns) ? value.dreamRuns.map(normalizeRun).filter((run) => Boolean(run)) : [],
    };
}
function normalizeObservation(value) {
    const record = isRecord(value) ? value : {};
    const observedAt = readString(record.observedAt) || new Date().toISOString();
    const requestId = readString(record.requestId) || `req_${stableHash(JSON.stringify(record))}`;
    const sourceText = readString(record.sourceText);
    const reply = readString(record.reply) || "";
    const scheduleFeedback = readScheduleFeedback(record.scheduleFeedback);
    return {
        id: readString(record.id) || `obs_${compactTimestamp(observedAt)}_${stableHash(`${requestId}:${sourceText || reply}`)}`,
        observedAt,
        requestId,
        ...(readString(record.messageId) ? { messageId: readString(record.messageId) } : {}),
        ...(sourceText ? { sourceText: limitText(sourceText, 1000) } : {}),
        ...(readString(record.mediaType) ? { mediaType: readString(record.mediaType) } : {}),
        actionType: readString(record.actionType) || "unknown",
        ok: Boolean(record.ok),
        reply: limitText(reply, 1000),
        ...(readCreatedEvents(record.createdEvents).length > 0 ? { createdEvents: readCreatedEvents(record.createdEvents) } : {}),
        ...(scheduleFeedback ? { scheduleFeedback } : {}),
    };
}
function readScheduleFeedback(value) {
    if (!isRecord(value))
        return undefined;
    const kind = readScheduleFeedbackKind(value.kind);
    if (!kind)
        return undefined;
    const targetDate = readString(value.targetDate);
    const preferredStartTimes = Array.isArray(value.preferredStartTimes)
        ? value.preferredStartTimes.filter((item) => typeof item === "string" && isValidTimeText(item))
        : [];
    const preferredWindows = Array.isArray(value.preferredWindows)
        ? value.preferredWindows.map(readPreferredWindow).filter((item) => Boolean(item))
        : [];
    const preferredReminderMinutes = Array.isArray(value.preferredReminderMinutes)
        ? value.preferredReminderMinutes.filter(isValidReminderMinutes)
        : [];
    const reasonCodes = Array.isArray(value.reasonCodes)
        ? uniqueReasonCodes(value.reasonCodes.filter((item) => typeof item === "string"))
        : [];
    return {
        kind,
        ...(isValidDateText(targetDate) ? { targetDate } : {}),
        ...(preferredStartTimes.length > 0 ? { preferredStartTimes: uniqueStrings(preferredStartTimes) } : {}),
        ...(preferredReminderMinutes.length > 0 ? { preferredReminderMinutes: uniqueNumbers(preferredReminderMinutes) } : {}),
        ...(preferredWindows.length > 0 ? { preferredWindows: uniqueWindows(preferredWindows) } : {}),
        ...(reasonCodes.length > 0 ? { reasonCodes } : {}),
    };
}
function readScheduleFeedbackKind(value) {
    if (value === "schedule_time_changed" || value === "schedule_option_selected" || value === "schedule_reminder_changed" || value === "schedule_canceled")
        return value;
    return undefined;
}
function normalizeEntry(value) {
    if (!isRecord(value))
        return null;
    const kind = readEntryKind(value.kind);
    const summary = readString(value.summary);
    const metadata = normalizeEntryMetadata(value.metadata);
    if (!kind || !summary)
        return null;
    return {
        id: readString(value.id) || `mem_${kind}_${stableHash(summary)}`,
        kind,
        summary,
        sourceIds: Array.isArray(value.sourceIds) ? uniqueStrings(value.sourceIds.filter((item) => typeof item === "string")) : [],
        ...(metadata ? { metadata } : {}),
        confidence: readNumber(value.confidence) ?? 0.5,
        status: readEntryStatus(value.status) || "candidate",
        reinforcementCount: readNumber(value.reinforcementCount) ?? 1,
        firstSeenAt: readString(value.firstSeenAt) || new Date().toISOString(),
        lastSeenAt: readString(value.lastSeenAt) || new Date().toISOString(),
        updatedAt: readString(value.updatedAt) || new Date().toISOString(),
    };
}
function normalizeRun(value) {
    if (!isRecord(value))
        return null;
    const runId = readString(value.runId);
    const ranAt = readString(value.ranAt);
    const since = readString(value.since);
    if (!runId || !ranAt || !since)
        return null;
    return {
        runId,
        ranAt,
        since,
        observationCount: readNumber(value.observationCount) ?? 0,
        entryCount: readNumber(value.entryCount) ?? 0,
    };
}
function emptySnapshot() {
    return { observations: [], entries: [], dreamRuns: [] };
}
function cloneSnapshot(snapshot) {
    return structuredClone(snapshot);
}
function isUsefulActionType(actionType) {
    return ["create_event", "create_events", "update_event", "confirm_delete", "daily_briefing", "seed_lite", "create_conflict"].includes(actionType);
}
function readEntryKind(value) {
    if (value === "pending_note" ||
        value === "interaction_history" ||
        value === "preference_candidate" ||
        value === "correction_signal" ||
        value === "recurring_pattern" ||
        value === "schedule_candidate") {
        return value;
    }
    return undefined;
}
function readEntryStatus(value) {
    if (value === "candidate" || value === "stable" || value === "stale" || value === "rejected")
        return value;
    return undefined;
}
function buildSeedScheduleMetadata(item) {
    const reminder = readReminderDateTime(item.reminderAt);
    const targetDate = isValidDateText(item.targetDate) ? item.targetDate : reminder?.date;
    const preferredStartTime = reminder?.time;
    const reasonCodes = [
        targetDate && (item.targetDate === targetDate ? "seed_target_date" : "seed_reminder_date"),
        preferredStartTime ? "seed_reminder_time" : undefined,
    ].filter((code) => Boolean(code));
    return normalizeEntryMetadata({
        ...(targetDate ? { targetDate } : {}),
        ...(preferredStartTime ? { preferredStartTime, preferredStartTimes: [preferredStartTime] } : {}),
        ...(reasonCodes.length > 0 ? { reasonCodes } : {}),
    });
}
function mergeEntryMetadata(current, candidate) {
    const normalizedCurrent = normalizeEntryMetadata(current);
    const normalizedCandidate = normalizeEntryMetadata(candidate);
    if (!normalizedCurrent)
        return normalizedCandidate;
    if (!normalizedCandidate)
        return normalizedCurrent;
    return normalizeEntryMetadata({
        ...normalizedCurrent,
        ...normalizedCandidate,
        preferredStartTimes: uniqueStrings([
            ...(normalizedCandidate.preferredStartTimes || []),
            ...(normalizedCurrent.preferredStartTimes || []),
        ]),
        preferredWindows: uniqueWindows([
            ...(normalizedCandidate.preferredWindows || []),
            ...(normalizedCurrent.preferredWindows || []),
        ]),
        preferredReminderMinutes: uniqueNumbers([
            ...(normalizedCandidate.preferredReminderMinutes || []),
            ...(normalizedCurrent.preferredReminderMinutes || []),
        ]),
        reasonCodes: uniqueReasonCodes([...(normalizedCurrent.reasonCodes || []), ...(normalizedCandidate.reasonCodes || [])]),
    });
}
function normalizeEntryMetadata(value) {
    if (!isRecord(value))
        return undefined;
    const targetDate = readString(value.targetDate);
    const preferredStartTime = readString(value.preferredStartTime);
    const preferredStartTimes = Array.isArray(value.preferredStartTimes)
        ? value.preferredStartTimes.filter((item) => typeof item === "string" && isValidTimeText(item))
        : [];
    const preferredWindows = Array.isArray(value.preferredWindows) ? value.preferredWindows.map(readPreferredWindow).filter((item) => Boolean(item)) : [];
    const preferredReminderMinutes = Array.isArray(value.preferredReminderMinutes)
        ? value.preferredReminderMinutes.filter(isValidReminderMinutes)
        : [];
    const durationMinutes = readNumber(value.durationMinutes);
    const reasonCodes = Array.isArray(value.reasonCodes)
        ? uniqueReasonCodes(value.reasonCodes.filter((item) => typeof item === "string"))
        : [];
    const normalizedStartTimes = uniqueStrings([
        ...(isValidTimeText(preferredStartTime) ? [preferredStartTime] : []),
        ...preferredStartTimes,
    ]);
    const normalized = {
        ...(isValidDateText(targetDate) ? { targetDate } : {}),
        ...(normalizedStartTimes[0] ? { preferredStartTime: normalizedStartTimes[0], preferredStartTimes: normalizedStartTimes } : {}),
        ...(preferredReminderMinutes.length > 0 ? { preferredReminderMinutes: uniqueNumbers(preferredReminderMinutes) } : {}),
        ...(preferredWindows.length > 0 ? { preferredWindows: uniqueWindows(preferredWindows) } : {}),
        ...(isValidDurationMinutes(durationMinutes) ? { durationMinutes } : {}),
        ...(reasonCodes.length > 0 ? { reasonCodes } : {}),
    };
    return Object.keys(normalized).length > 0 ? normalized : undefined;
}
function readReminderDateTime(value) {
    const normalized = value?.trim().replace("T", " ");
    if (!normalized)
        return undefined;
    const [date, timeWithZone] = normalized.split(" ");
    const time = timeWithZone?.slice(0, 5);
    if (!isValidDateText(date) || !isValidTimeText(time))
        return undefined;
    return { date, time };
}
function readPreferredWindow(value) {
    if (value === "morning" || value === "afternoon" || value === "evening" || value === "later")
        return value;
    return undefined;
}
function uniqueWindows(values) {
    return values.filter((value, index) => values.indexOf(value) === index);
}
function uniqueReasonCodes(values) {
    const result = [];
    for (const value of values) {
        const trimmed = value.trim();
        if (trimmed && !result.includes(trimmed))
            result.push(trimmed);
    }
    return result;
}
function isWithinWindow(value, since, now) {
    const time = Date.parse(value);
    const start = Date.parse(since);
    const end = Date.parse(now);
    return Number.isFinite(time) && Number.isFinite(start) && Number.isFinite(end) && time >= start && time <= end;
}
function hoursBefore(now, hours) {
    const time = Date.parse(now);
    const base = Number.isFinite(time) ? time : Date.now();
    return new Date(base - hours * 60 * 60 * 1000).toISOString();
}
function compactTimestamp(value) {
    return value.replace(/[^0-9]/g, "").slice(0, 14) || String(Date.now());
}
function stableHash(value) {
    let hash = 5381;
    for (let index = 0; index < value.length; index += 1)
        hash = (hash * 33) ^ value.charCodeAt(index);
    return (hash >>> 0).toString(36);
}
function limitText(value, maxLength) {
    return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}
function readReplyStartTime(reply) {
    const match = /(?:^|\D)(\d{2}):(\d{2})(?=$|\D)/.exec(reply);
    if (!match)
        return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59)
        return null;
    return `${match[1]}:${match[2]}`;
}
function readObservationStartTimes(observation) {
    const structured = (observation.createdEvents || []).map((event) => event.startTime).filter(isValidTimeText);
    if (structured.length > 0)
        return [...new Set(structured)];
    const fallback = readReplyStartTime(observation.reply);
    return fallback ? [fallback] : [];
}
function readCreatedEvents(value) {
    if (!Array.isArray(value))
        return [];
    return value
        .map((item) => {
        if (!isRecord(item))
            return null;
        const title = readString(item.title);
        const date = readString(item.date);
        const startTime = readString(item.startTime);
        if (!title || !date || !isValidTimeText(startTime))
            return null;
        return { title: limitText(title, 200), date, startTime };
    })
        .filter((item) => Boolean(item));
}
function isValidTimeText(value) {
    if (!value)
        return false;
    const match = /^(\d{2}):(\d{2})$/.exec(value);
    if (!match)
        return false;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}
function isValidDateText(value) {
    if (!value)
        return false;
    const [yearText, monthText, dayText] = value.split("-");
    if (!yearText || !monthText || !dayText || yearText.length !== 4 || monthText.length !== 2 || dayText.length !== 2)
        return false;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
function isValidDurationMinutes(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 15 && value <= 240;
}
function isValidReminderMinutes(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1440;
}
function uniqueStrings(values) {
    return [...new Set(values.filter((value) => value.trim().length > 0))].sort();
}
function uniqueNumbers(values) {
    const positives = [...new Set(values.filter((value) => Number.isInteger(value) && value > 0))].sort((a, b) => b - a).slice(0, 3);
    if (positives.length > 0)
        return positives;
    return values.some((value) => value === 0) ? [0] : [];
}
function minDateText(a, b) {
    return Date.parse(a) <= Date.parse(b) ? a : b;
}
function maxDateText(a, b) {
    return Date.parse(a) >= Date.parse(b) ? a : b;
}
function readString(value) {
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
function readNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
