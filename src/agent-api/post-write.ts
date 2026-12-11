// 写后同步：日历结果已经确定，提醒与待办同步分别执行，失败只补充警告，不覆盖写入事实。
import type { CalendarAction } from "../contract/index.js";
import type { FeishuCalendarEvent } from "../calendar/feishu/types.js";
import type { SeedLiteStore } from "../seed-lite/index.js";
import { parseEventStart } from "./event-query.js";
import { mapRecurrenceRule } from "../calendar/feishu/mapper.js";
import type { WechatReminderJob } from "../wechat-reminder/index.js";
import type { ShortTermStateStore } from "../state/index.js";
import { buildWechatReminderJobs, DEFAULT_WECHAT_REMINDER_LEAD_MINUTES, normalizeLeadMinutes, type WechatReminderStore } from "../wechat-reminder/index.js";
import { completeSeedLiteSources } from "./todo-inbox.js";

import { reminderMatchesEvent as matchesUpdatedInstance } from '../wechat-reminder/event-reference.js';
import type { InstanceReminderSettings } from '../wechat-reminder/recurring-series.js';
import type { EventDraft } from '../contract/index.js';
type ReminderFields = Pick<EventDraft, 'reminderMinutes'|'reminderAtStart'>;

type WriteContext = {
  action: CalendarAction;
  data: FeishuCalendarEvent | FeishuCalendarEvent[];
  state: ShortTermStateStore;
  seedStore?: SeedLiteStore;
  wechatReminderStore?: WechatReminderStore;
  defaultLeads: number[];
  now?: string;
  timezone?: string;
  presentation?: "wechat" | "standalone";
};

// 提前提醒和到点提醒分别保存；仅要求到点时不额外套用默认提前量。
export function reminderSettings(request: ReminderFields, fallback: number[]): InstanceReminderSettings {
    const atStart = request.reminderAtStart === true;
    const leadMinutes = normalizeLeadMinutes(request.reminderMinutes, atStart ? [] : fallback);
    if (atStart)
        return leadMinutes.length ? { leadMinutes, leadSource: "explicit", includeAtStart: true } : { leadMinutes: [0], leadSource: "at_start" };
    return { leadMinutes, ...(request.reminderMinutes !== undefined ? { leadSource: "explicit" } : {}) };
}
// 从分别保存的任务恢复提醒设置，改时间时仍保留两个提醒点。
function settingsFromJobs(jobs: readonly WechatReminderJob[]): InstanceReminderSettings {
    const leadMinutes = [...new Set(jobs.filter(job => job.leadMinutes > 0).map(job => job.leadMinutes))];
    const atStart = jobs.some(job => job.leadSource === "at_start" && job.leadMinutes === 0);
    if (atStart)
        return reminderSettings({ reminderMinutes: leadMinutes, reminderAtStart: true }, []);
    const explicit = jobs.some(job => job.leadSource === "explicit" || !DEFAULT_WECHAT_REMINDER_LEAD_MINUTES.includes(job.leadMinutes));
    return { leadMinutes, ...(explicit ? { leadSource: "explicit" } : {}) };
}
// 每个同步步骤独立失败，返回可直接附在事实回执后的提示。
export async function synchronizeCalendarWrite(input: WriteContext): Promise<string> {
    const warnings: string[] = [];
    warnings.push(await runPostWriteStep("微信提醒同步", () => synchronizeReminders(input)));
    warnings.push(await runPostWriteStep("待办状态同步", async () => {
        const sourceIds = input.action.type === "create_events"
            ? input.action.events.flatMap((event) => event.sourceIds || [])
            : input.action.type === "create_event" || input.action.type === "create_recurring_event"
                ? input.action.event.sourceIds || [] : [];
        await completeSeedLiteSources(sourceIds, input.seedStore, input.state);
    }));
    return warnings.filter(Boolean).join("");
}
// 日历成功删除后，只清理对应提醒；失败不得让调用方再次删除日程。
export async function synchronizeCalendarDeletion(store: WechatReminderStore | undefined, eventIds: string[]): Promise<string> {
    return runPostWriteStep("微信提醒取消", async () => { await store?.cancelForEvents(eventIds); });
}
// 日志只记录步骤名，避免把供应商异常中的密钥或响应内容输出。
async function runPostWriteStep(label: string, run: () => Promise<void>): Promise<string> {
    try {
        await run();
        return "";
    }
    catch {
        console.warn(`${label}失败，日历操作结果已保留。`);
        return `\n${label}失败，请检查提醒或待办状态；无需重复提交日历操作。`;
    }
}
// 只针对已成功写入的日程创建或更新提醒。
export async function synchronizeReminders(input: Omit<WriteContext, 'state'|'seedStore'|'defaultLeads'> & { defaultLeads?: number[] }): Promise<void> {
    const store = input.wechatReminderStore;
    if (!store)
        return;
    if (input.action.type === "create_recurring_event" && !Array.isArray(input.data)) {
        if (!store.upsertRecurringSeries)
            throw new Error("当前提醒存储不支持重复模板");
        const requested = input.action.event;
        if (!input.data.recurrence || canonicalRule(input.data.recurrence) !== canonicalRule(mapRecurrenceRule(requested.recurrence)))
            throw new Error("日历未确认相同的重复规则");
        const start = parseEventStart(input.data.start), end = parseEventStart(input.data.end || "");
        if (!start.date || !start.startTime)
            throw new Error("日历未返回有效的系列起始时间");
        const event = { ...requested, title: input.data.title, date: start.date, startTime: start.startTime, ...(end.date && end.startTime ? { endDate: end.date, endTime: end.startTime } : {}) };
        const now = input.now || new Date().toISOString();
        await store.upsertRecurringSeries({ eventId: input.data.id, event, ...reminderSettings(requested, input.defaultLeads || []), registeredAt: now, ...(input.timezone && input.timezone !== "Asia/Shanghai" ? { timezone: input.timezone } : {}) }, now);
        return;
    }
    if (input.action.type === "create_event" && !Array.isArray(input.data)) {
        const settings = reminderSettings(input.action.event, input.defaultLeads || []);
        await saveNewReminders(store, [reminderWrite(input.data, settings, input)], input.presentation);
    }
    else if (input.action.type === "create_events" && Array.isArray(input.data)) {
        const drafts = input.action.events;
        await saveNewReminders(store, input.data.map((event, index) => {
            const settings = reminderSettings(drafts[index] || {}, input.defaultLeads || []);
            return reminderWrite(event, settings, input);
        }), input.presentation);
    }
    else if (input.action.type === "update_event" && !Array.isArray(input.data)) {
        const patch = input.action.patch;
        const updatedEvent = input.data;
        const current = await store.snapshot?.();
        const knownJobs = (current?.jobs || await store.list()).filter((job) => matchesUpdatedInstance(job, updatedEvent.id));
        const existingJobs = knownJobs.filter(job => job.status !== "sent");
        const templates = current?.recurringSeries || await store.listRecurringSeries?.() || [];
        const series = templates.find(template => belongsToSeriesInstance(template.eventId, updatedEvent.id));
        if (templates.some(template => template.eventId === updatedEvent.id))
            throw new Error('重复系列修改需要专用接线，保留原提醒模板');
        const explicitReminder = patch.reminderMinutes !== undefined || patch.reminderAtStart !== undefined;
        const saved = current?.eventSettings?.find(item => item.eventId === updatedEvent.id);
        const override = series?.reminderOverrides?.find(item => item.instanceId === updatedEvent.id);
        const legacyJobs = existingJobs.concat(confirmedLegacyJobs(knownJobs, updatedEvent));
        const directJobs = legacyJobs.filter(job => job.eventId === updatedEvent.id);
        const inherited = override || saved || (directJobs.length ? settingsFromJobs(directJobs) : undefined) || series || (legacyJobs.length ? settingsFromJobs(legacyJobs) : undefined);
        if (!explicitReminder && !inherited)
            return;
        const settings = explicitReminder ? reminderPatchSettings(patch, inherited, input.presentation) : inherited || { leadMinutes: [] };
        const write = reminderWrite(updatedEvent, settings, input, series?.eventId);
        if (store.replaceEventReminders) {
            await store.replaceEventReminders([write]);
            return;
        }
        // 兼容仅提供旧接口的调用方。
        if (series && explicitReminder) {
            if (!store.upsertRecurringInstanceReminder)
                throw new Error("当前提醒存储不支持保存单次提醒设置");
            await store.upsertRecurringInstanceReminder(series.eventId, updatedEvent.id, { ...settings });
        }
        await store.cancelForEvents([updatedEvent.id]);
        if (write.jobs.length)
            await store.addMany(write.jobs.filter(job => !knownJobs.some(known => (known.status === "sent" || known.deliveryUncertain) && known.dueAt === job.dueAt)));
    }
}
// 只改一类提醒时保留另一类。单独给零值表示关闭两类。
function reminderPatchSettings(patch: ReminderFields, previous?: InstanceReminderSettings, presentation?: WriteContext["presentation"]): InstanceReminderSettings {
    const inheritAtStart = presentation === "wechat" || patch.reminderMinutes === undefined;
    const atStart = inheritAtStart && (previous?.includeAtStart || previous?.leadSource === "at_start");
    const fallback = presentation !== "wechat" && patch.reminderAtStart === true ? [] : previous?.leadMinutes || [];
    const leads = normalizeLeadMinutes(patch.reminderMinutes, fallback);
    return reminderSettings({
        reminderMinutes: leads,
        reminderAtStart: patch.reminderAtStart ?? (leads.length > 0 && atStart),
    }, []);
}
// 旧队列缺少独立设置时，只将日历仍确认启用的已发提醒纳入继承。
function confirmedLegacyJobs(jobs: readonly WechatReminderJob[], event: FeishuCalendarEvent) {
    const leads = new Set(normalizeLeadMinutes(event.reminderMinutes, []));
    if (event.reminderAtStart)
        leads.add(0);
    return jobs.filter(job => job.status === "sent" && leads.has(job.leadMinutes));
}
// 日程可以保留原提醒偏好，但这次错过的钟点不补发。
function reminderWrite(event: FeishuCalendarEvent, settings: InstanceReminderSettings, input: Pick<WriteContext, "now" | "timezone">, seriesId?: string) {
    const cutoff = input.now ? Date.parse(input.now) : Number.NEGATIVE_INFINITY;
    const jobs = buildWechatReminderJobs(event, settings.leadMinutes, { ...settings, timezone: input.timezone })
        .filter(job => Date.parse(job.dueAt) >= cutoff)
        .map(job => seriesId ? { ...job, parentSeriesId: seriesId } : job);
    return { eventId: event.id, settings, jobs, seriesId };
}
// 批量新建沿用同一次存储事务。
async function saveNewReminders(store: WechatReminderStore, writes: ReturnType<typeof reminderWrite>[], presentation?: WriteContext["presentation"]) {
    if (presentation === "wechat" && store.replaceEventReminders)
        await store.replaceEventReminders(writes);
    else
        await store.addMany(writes.flatMap(write => write.jobs));
}
// 规范化飞书返回的规则字段顺序，不能把未确认或不同的重复规则登记为本地提醒。
function canonicalRule(rule: string): string { const fields = rule.replace(/^RRULE:/i, "").toUpperCase().split(";").filter(Boolean); if (!fields.some(f => f.startsWith("INTERVAL=")))
    fields.push("INTERVAL=1"); return fields.map(f => f.startsWith("BYDAY=") ? "BYDAY=" + f.slice(6).split(",").sort().join(",") : f).sort().join(";"); }
// 供应商实例编号携带原始时刻，窗口外实例也必须记录排除，防止旧时刻日后被重新生成。
function belongsToSeriesInstance(seriesId: string, eventId: string): boolean { const prefix = (seriesId.endsWith('_0') ? seriesId.slice(0, -2) : seriesId) + '_'; if (!eventId.startsWith(prefix))
    return false; const suffix = eventId.slice(prefix.length); return /^-?\d+$/.test(suffix) && Number.isSafeInteger(Number(suffix)) && Number(suffix) !== 0; }
