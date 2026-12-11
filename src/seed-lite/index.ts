// 待推进事项保存业务约束；收件箱和规划器共用校验，不在存储层猜测时间或自动排期。

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { lock } from "proper-lockfile";
import type { RecurrenceRuleDraft, RecurrenceWeekday } from "../contract/index.js";
import { normalizeTodoNotes } from "../contract/todo-notes.js";

export type SeedPlanningFields = {
  durationMinutes?: number;
  durationEstimated?: boolean;
  priority?: 1 | 2 | 3;
  deadline?: string;
  preferredWindow?: "morning" | "afternoon" | "evening";
  splitAllowed?: boolean;
  minBlockMinutes?: number;
};

export type SeedLiteItem = SeedPlanningFields & {
  notes?: string;
  seedId: string;
  title: string;
  targetDate?: string;
  startTime?: string;
  recurrence?: RecurrenceRuleDraft;
  reminderAt?: string;
  reminderAtStart?: boolean;
  status?: "shelved";
  pullbackCount?: number;
  lastPullbackAt?: string;
  createdAt?: string;
  sourceText?: string;
};

export type SeedLiteInput = SeedPlanningFields & {
  notes?: string;
  title: string;
  targetDate?: string;
  startTime?: string;
  recurrence?: RecurrenceRuleDraft;
  reminderAt?: string;
  reminderAtStart?: boolean;
  createdAt?: string;
  sourceText?: string;
};

export type SeedLitePatch = Omit<SeedPlanningFields, "deadline" | "preferredWindow"> & {
  notes?: string;
  deadline?: string | null;
  preferredWindow?: SeedPlanningFields["preferredWindow"] | null;
  title?: string;
  targetDate?: string;
  startTime?: string;
  recurrence?: RecurrenceRuleDraft;
  reminderAt?: string;
  reminderAtStart?: boolean;
  clearReminder?: boolean;
  status?: "active" | "shelved";
  pullbackCount?: number;
  lastPullbackAt?: string;
};

export type SeedLiteStore = {
  list(): Promise<SeedLiteItem[]>;
  add(input: SeedLiteInput): Promise<SeedLiteItem>;
  complete(seedIds: string[]): Promise<SeedLiteItem[]>;
  update(seedIds: string[], patch: SeedLitePatch): Promise<SeedLiteItem[]>;
  // 基于最新事项同步计算整批更新；可选方法兼容旧自定义 store。
  updateLatest?(transform: (items: SeedLiteItem[]) => SeedLiteItem[]): Promise<SeedLiteItem[]>;
};

// 创建内存 Seed store，供测试和无文件配置的本地链路使用。
export function createMemorySeedLiteStore(initialItems: SeedLiteItem[] = []): SeedLiteStore {
  let items = sanitizeSeedItems(initialItems);
  return {
    async list() {
      return structuredClone(items);
    },
    async add(input) {
      const item = createSeedLiteItem(input);
      const existing = items.find((candidate) => candidate.title === item.title);
      if (existing) {
        const updated = applySeedPlanningPatch(existing, { notes: input.notes });
        items = items.map(candidate => candidate.seedId === existing.seedId ? updated : candidate);
        return structuredClone(updated);
      }
      // 保存全部事项；展示条数由调用方决定，不能在新增时丢掉旧待办。
      items = [...items, item];
      return structuredClone(item);
    },
    async complete(seedIds) {
      const completed = new Set(seedIds.map((seedId) => seedId.trim()).filter(Boolean));
      items = items.filter((item) => !completed.has(item.seedId));
      return structuredClone(items);
    },
    async update(seedIds, patch) {
      const targets = new Set(seedIds.map((seedId) => seedId.trim()).filter(Boolean));
      items = updateSeedLiteItems(items, targets, patch);
      return structuredClone(items);
    },
    async updateLatest(transform) {
      // 计算前复制，回调报错或保留输入引用都不能修改已保存的事项。
      items = sanitizeSeedItems(transform(structuredClone(items)));
      return structuredClone(items);
    },
  };
}

// 创建文件 Seed store，供微信入口和主动早晚报共享。
export function createFileSeedLiteStore(filePath: string): SeedLiteStore {
  return {
    async list() {
      return readSeedLiteItems(filePath);
    },
    async add(input) {
      return withSeedFileLock(filePath, async () => {
        const items = await readSeedLiteItems(filePath);
        const item = createSeedLiteItem(input);
        const existing = items.find((candidate) => candidate.title === item.title);
        if (existing) {
          const updated = applySeedPlanningPatch(existing, { notes: input.notes });
          await writeSeedLiteItems(filePath, items.map(candidate => candidate.seedId === existing.seedId ? updated : candidate));
          return updated;
        }
        // 文件和内存采用相同保留规则，新增不会删除已有事项。
        await writeSeedLiteItems(filePath, [...items, item]);
        return item;
      });
    },
    async complete(seedIds) {
      const completed = new Set(seedIds.map((seedId) => seedId.trim()).filter(Boolean));
      return withSeedFileLock(filePath, async () => {
        const next = (await readSeedLiteItems(filePath)).filter((item) => !completed.has(item.seedId));
        await writeSeedLiteItems(filePath, next);
        return next;
      });
    },
    async update(seedIds, patch) {
      const targets = new Set(seedIds.map((seedId) => seedId.trim()).filter(Boolean));
      return withSeedFileLock(filePath, async () => {
        const next = updateSeedLiteItems(await readSeedLiteItems(filePath), targets, patch);
        await writeSeedLiteItems(filePath, next);
        return next;
      });
    },
    async updateLatest(transform) {
      // 与新增、完成和字段更新共用同一把锁，判断和写回之间不接受其他写入。
      return withSeedFileLock(filePath, async () => {
        const next = sanitizeSeedItems(transform(await readSeedLiteItems(filePath)));
        await writeSeedLiteItems(filePath, next);
        return next;
      });
    },
  };
}

// 新事项使用独立编号；保留旧索引参数以兼容调用方，但不再用数量生成编号。
export function createSeedLiteItem(input: SeedLiteInput, _legacyIndex?: number): SeedLiteItem {
  const notes = normalizeTodoNotes(input);
  if (!notes) throw new Error("待办备注需要不超过2000字的文本，未更新事项。");
  return {
    ...(notes.notes ? { notes: notes.notes } : {}),
    ...normalizeSeedPlanningFields(input),
    seedId: `seed_${randomUUID()}`,
    title: input.title.trim(),
    ...(input.targetDate ? { targetDate: input.targetDate } : {}),
    ...(input.startTime ? { startTime: input.startTime } : {}),
    ...(input.recurrence ? { recurrence: input.recurrence } : {}),
    ...(input.reminderAt ? { reminderAt: input.reminderAt } : {}),
    ...(input.reminderAtStart === true ? { reminderAtStart: true } : {}),
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    ...(input.sourceText ? { sourceText: input.sourceText } : {}),
  };
}

// 生成早晚报里的待推进片段。
export function formatSeedLiteSection(items: SeedLiteItem[]): string {
  const sanitized = sanitizeSeedItems(items);
  if (sanitized.length === 0) return "";
  return ["待推进收件箱：", ...sanitized.map((item, index) => `${index + 1}. ${formatSeedLiteItem(item)}`)].join("\n");
}

// 磁盘文件必须有事项数组；只有文件不存在才视为首次启动，其他错误统一脱敏。
async function readSeedLiteItems(filePath: string): Promise<SeedLiteItem[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    if (!isRecord(parsed) || !Array.isArray(parsed.seedItems)) throw new Error("磁盘结构无效");
    return sanitizeSeedItems(parsed.seedItems);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return [];
    throw new Error("Seed Lite 文件读取失败，未更新记录。");
  }
}

// 锁覆盖读取、去重或修改、写回；采用项目已有的心跳和过期锁恢复方式。
async function withSeedFileLock<T>(filePath: string, run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const release = await lock(filePath, {
    realpath: false,
    retries: { retries: 15, minTimeout: 100, maxTimeout: 1000 },
  });
  try {
    return await run();
  } finally {
    await release();
  }
}

// 独占创建私有临时文件再原子替换，读者只会看到上次或本次的完整内容。
async function writeSeedLiteItems(filePath: string, items: SeedLiteItem[]) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify({ seedItems: items }, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function updateSeedLiteItems(items: SeedLiteItem[], targets: Set<string>, patch: SeedLitePatch): SeedLiteItem[] {
  return items.map((item) => {
    if (!targets.has(item.seedId)) return item;
    const next = applySeedPlanningPatch({
      ...item,
      ...(patch.title?.trim() ? { title: patch.title.trim() } : {}),
      ...(patch.targetDate ? { targetDate: patch.targetDate } : {}),
      ...(patch.startTime ? { startTime: patch.startTime } : {}),
      ...(patch.recurrence ? { recurrence: patch.recurrence } : {}),
    }, patch);
    if (patch.clearReminder) {
      delete next.reminderAt;
      delete next.startTime;
      delete next.recurrence;
      delete next.reminderAtStart;
    }
    if (!patch.clearReminder && patch.reminderAt) next.reminderAt = patch.reminderAt;
    if (!patch.clearReminder && patch.reminderAtStart === true) next.reminderAtStart = true;
    if (patch.status === "shelved") next.status = "shelved";
    if (patch.status === "active") delete next.status;
    if (Number.isInteger(patch.pullbackCount) && Number(patch.pullbackCount) >= 0) next.pullbackCount = Number(patch.pullbackCount);
    if (isDateText(patch.lastPullbackAt)) next.lastPullbackAt = patch.lastPullbackAt;
    return next;
  });
}

function formatSeedLiteItem(item: SeedLiteItem): string {
  const reminder = formatSeedLiteReminderTime(item);
  const meta = [item.targetDate, reminder ? `提醒：${reminder}` : ""].filter(Boolean);
  return meta.length > 0 ? `${item.title}（${meta.join("，")}）` : item.title;
}

export function isSeedLiteReminder(item: SeedLiteItem): boolean {
  return Boolean(item.reminderAt || (item.reminderAtStart === true && item.startTime && item.recurrence));
}

export function formatSeedLiteReminderTime(item: Pick<SeedLiteItem, 'reminderAt' | 'reminderAtStart' | 'startTime' | 'recurrence'>): string {
  if (item.reminderAt) return item.reminderAt;
  if (item.reminderAtStart === true && item.startTime && item.recurrence) return `${formatRecurrenceRule(item.recurrence)} ${item.startTime}`;
  return "";
}

function sanitizeSeedItems(value: unknown[]): SeedLiteItem[] {
  return value.map(normalizeSeedLiteItem).filter((item): item is SeedLiteItem => Boolean(item));
}

function normalizeSeedLiteItem(value: unknown): SeedLiteItem | null {
  const planning = isRecord(value) ? normalizeSeedPlanningFields(value) : {};
  if (!isRecord(value) || !isNonEmptyString(value.seedId) || !isNonEmptyString(value.title)) return null;
  const notes = normalizeTodoNotes(value);
  if (!notes) throw new Error("待办备注需要不超过2000字的文本，未更新事项。");
  return {
    ...(notes.notes ? { notes: notes.notes } : {}),
    ...planning,
    seedId: value.seedId,
    title: value.title,
    ...(isNonEmptyString(value.targetDate) ? { targetDate: value.targetDate } : {}),
    ...(isTimeText(value.startTime) ? { startTime: value.startTime } : {}),
    ...(isRecord(value.recurrence) && normalizeRecurrenceRule(value.recurrence) ? { recurrence: normalizeRecurrenceRule(value.recurrence)! } : {}),
    ...(isNonEmptyString(value.reminderAt) ? { reminderAt: value.reminderAt } : {}),
    ...(value.reminderAtStart === true ? { reminderAtStart: true } : {}),
    ...(value.status === "shelved" ? { status: "shelved" as const } : {}),
    ...(Number.isInteger(value.pullbackCount) && Number(value.pullbackCount) >= 0 ? { pullbackCount: Number(value.pullbackCount) } : {}),
    ...(isDateText(value.lastPullbackAt) ? { lastPullbackAt: value.lastPullbackAt } : {}),
    ...(isNonEmptyString(value.createdAt) ? { createdAt: value.createdAt } : {}),
    ...(isNonEmptyString(value.sourceText) ? { sourceText: value.sourceText } : {}),
  };
}

// 新字段存在但非法时明确拒绝，旧文件缺字段时保持原有含义。
export function normalizeSeedPlanningFields(value: unknown): SeedPlanningFields {
  if (!isRecord(value)) throw new Error("待办约束格式无效，未更新事项。");
  const result: SeedPlanningFields = {};
  for (const key of ["durationMinutes", "minBlockMinutes"] as const) {
    if (value[key] === undefined) continue;
    if (!Number.isSafeInteger(value[key]) || Number(value[key]) < 1 || Number(value[key]) > 10080) throw new Error("待办时长与最小分段需要1至10080之间的整数。");
    result[key] = Number(value[key]);
  }
  if (result.durationMinutes !== undefined && result.minBlockMinutes !== undefined && result.minBlockMinutes > result.durationMinutes) throw new Error("最小分段不能超过待办总时长。");
  for (const key of ["durationEstimated", "splitAllowed"] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "boolean") throw new Error("待办估算与拆分标记需要布尔值。");
    result[key] = value[key];
  }
  if (value.priority !== undefined) {
    if (value.priority !== 1 && value.priority !== 2 && value.priority !== 3) throw new Error("待办优先级需要1、2或3。");
    result.priority = value.priority;
  }
  if (value.deadline !== undefined) {
    if (typeof value.deadline !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.deadline) || !isDateText(value.deadline)) throw new Error("待办截止日期无效。");
    result.deadline = value.deadline;
  }
  if (value.preferredWindow !== undefined) {
    if (typeof value.preferredWindow !== "string" || !["morning", "afternoon", "evening"].includes(value.preferredWindow)) throw new Error("待办时段需要上午、下午或晚上。");
    result.preferredWindow = value.preferredWindow as SeedPlanningFields["preferredWindow"];
  }
  return result;
}

// 只改本轮明确约束；null解除指定限制，其余字段和旧事项事实继续保留。
export function applySeedPlanningPatch(item: SeedLiteItem, patch: SeedLitePatch): SeedLiteItem {
  const notes = normalizeTodoNotes(patch);
  if (!notes) throw new Error("待办备注需要不超过2000字的文本，未更新事项。");
  const incoming = normalizeSeedPlanningFields({ ...patch, deadline: patch.deadline === null ? undefined : patch.deadline, preferredWindow: patch.preferredWindow === null ? undefined : patch.preferredWindow });
  const next = { ...item, ...incoming };
  if (notes.notes !== undefined) {
    if (notes.notes === "") delete next.notes;
    else next.notes = notes.notes;
  }
  if (patch.deadline === null) delete next.deadline;
  if (patch.preferredWindow === null) delete next.preferredWindow;
  normalizeSeedPlanningFields(next);
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDateText(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  const [yearText, monthText, dayText] = value.split("-");
  if (!yearText || !monthText || !dayText || yearText.length !== 4 || monthText.length !== 2 || dayText.length !== 2) return false;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isTimeText(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  const [hourText, minuteText, secondText] = value.split(":");
  if (!hourText || !minuteText || hourText.length !== 2 || minuteText.length !== 2) return false;
  if (secondText !== undefined && secondText.length !== 2) return false;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = secondText === undefined ? 0 : Number(secondText);
  return Number.isInteger(hour) && Number.isInteger(minute) && Number.isInteger(second) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function normalizeRecurrenceRule(value: Record<string, unknown>): RecurrenceRuleDraft | null {
  if ("rrule" in value) return null;
  if (value.interval !== undefined && (!Number.isInteger(value.interval) || Number(value.interval) <= 0)) return null;
  if (value.count !== undefined && (!Number.isInteger(value.count) || Number(value.count) <= 0)) return null;

  const common = {
    ...(Number.isInteger(value.interval) ? { interval: Number(value.interval) } : {}),
    ...(Number.isInteger(value.count) ? { count: Number(value.count) } : {}),
  };
  if (value.frequency === "daily") {
    if ("byWeekday" in value) return null;
    return { frequency: "daily", ...common };
  }
  if (value.frequency === "weekly") {
    if (!Array.isArray(value.byWeekday) || value.byWeekday.length === 0) return null;
    if (!value.byWeekday.every(isRecurrenceWeekday)) return null;
    return { frequency: "weekly", ...common, byWeekday: [...new Set(value.byWeekday)] };
  }
  return null;
}

function isRecurrenceWeekday(value: unknown): value is RecurrenceWeekday {
  return value === "MO" || value === "TU" || value === "WE" || value === "TH" || value === "FR" || value === "SA" || value === "SU";
}

function formatRecurrenceRule(recurrence: RecurrenceRuleDraft): string {
  if (recurrence.frequency === "daily") return "每天";
  return `每周${recurrence.byWeekday.map(formatWeekday).join("、")}`;
}

function formatWeekday(value: RecurrenceWeekday): string {
  const labels: Record<RecurrenceWeekday, string> = {
    MO: "一",
    TU: "二",
    WE: "三",
    TH: "四",
    FR: "五",
    SA: "六",
    SU: "日",
  };
  return labels[value];
}
