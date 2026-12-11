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

type WriteContext = {
  action: CalendarAction;
  data: FeishuCalendarEvent | FeishuCalendarEvent[];
  state: ShortTermStateStore;
  seedStore?: SeedLiteStore;
  wechatReminderStore?: WechatReminderStore;
  defaultLeads: number[];
  now?: string;
};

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
  } catch {
    console.warn(`${label}失败，日历操作结果已保留。`);
    return `\n${label}失败，请检查提醒或待办状态；无需重复提交日历操作。`;
  }
}

// 只针对已成功写入的日程创建或更新提醒。
async function synchronizeReminders(input: WriteContext): Promise<void> {
  const store = input.wechatReminderStore;
  if (!store) return;
  if(input.action.type === "create_recurring_event" && !Array.isArray(input.data)){
    if(!store.upsertRecurringSeries)throw new Error("当前提醒存储不支持重复模板");
    const requested=input.action.event;
    if(!input.data.recurrence||canonicalRule(input.data.recurrence)!==canonicalRule(mapRecurrenceRule(requested.recurrence)))throw new Error("日历未确认相同的重复规则");
    const start=parseEventStart(input.data.start),end=parseEventStart(input.data.end||"");
    if(!start.date||!start.startTime)throw new Error("日历未返回有效的系列起始时间");
    const event={...requested,title:input.data.title,date:start.date,startTime:start.startTime,...(end.date&&end.startTime?{endDate:end.date,endTime:end.startTime}:{})};
    const now=input.now||new Date().toISOString();
    await store.upsertRecurringSeries({eventId:input.data.id,event,leadMinutes:requested.reminderAtStart?[0]:normalizeLeadMinutes(requested.reminderMinutes,input.defaultLeads),...(requested.reminderAtStart?{leadSource:"at_start" as const}:requested.reminderMinutes!==undefined?{leadSource:"explicit" as const}:{}),registeredAt:now},now);
    return;
  }
  if (input.action.type === "create_event" && !Array.isArray(input.data)) {
    const event = input.action.event;
    await store.addMany(buildWechatReminderJobs(input.data, normalizeLeadMinutes(event.reminderMinutes, input.defaultLeads), {
      leadSource: event.reminderAtStart ? "at_start" : event.reminderMinutes !== undefined ? "explicit" : undefined,
    }));
  } else if (input.action.type === "create_events" && Array.isArray(input.data)) {
    const drafts = input.action.events;
    await store.addMany(input.data.flatMap((event, index) => buildWechatReminderJobs(event, normalizeLeadMinutes(drafts[index]?.reminderMinutes, input.defaultLeads), {
      leadSource: drafts[index]?.reminderAtStart ? "at_start" : drafts[index]?.reminderMinutes !== undefined ? "explicit" : undefined,
    })));
  } else if (input.action.type === "update_event" && !Array.isArray(input.data)) {
    const patch = input.action.patch;
    const updatedEvent = input.data;
    const knownJobs = (await store.list()).filter((job) => matchesUpdatedInstance(job, updatedEvent.id));
    const existingJobs=knownJobs.filter(job=>job.status!=="sent");
    const series=(await store.listRecurringSeries?.()||[]).find(series=>belongsToSeriesInstance(series.eventId,updatedEvent.id));
    const master=(await store.listRecurringSeries?.()||[]).some(series=>series.eventId===updatedEvent.id);
    if(master)throw new Error('重复系列修改需要专用接线，保留原提醒模板');
    const explicitReminder = patch.reminderMinutes !== undefined || patch.reminderAtStart === true;
    if (!explicitReminder && existingJobs.length === 0 && !series) return;
    const override = series?.reminderOverrides?.find(item => item.instanceId === updatedEvent.id);
    const priorJobs = series ? knownJobs : existingJobs;
    const inherited = override || (priorJobs.length ? {
      leadMinutes: [...new Set(priorJobs.map(job => job.leadMinutes))],
      leadSource: priorJobs.some(job => job.leadSource === "at_start") ? "at_start" as const
        : priorJobs.some(job => job.leadSource === "explicit" || !DEFAULT_WECHAT_REMINDER_LEAD_MINUTES.includes(job.leadMinutes)) ? "explicit" as const : undefined,
    } : series);
    const leadSource = patch.reminderAtStart === true ? "at_start"
      : patch.reminderMinutes !== undefined ? "explicit" : inherited?.leadSource;
    const leads = leadSource === "at_start" ? [0] : explicitReminder
      ? normalizeLeadMinutes(patch.reminderMinutes, input.defaultLeads) : inherited?.leadMinutes || [];
    if (series && explicitReminder) {
      if (!store.upsertRecurringInstanceReminder) throw new Error("当前提醒存储不支持保存单次提醒设置");
      await store.upsertRecurringInstanceReminder(series.eventId, updatedEvent.id, { leadMinutes: leads, ...(leadSource ? { leadSource } : {}) });
    }
    await store.cancelForEvents([updatedEvent.id]);
    if (leads.length === 0 && leadSource !== "at_start") return;
    const jobs=buildWechatReminderJobs(updatedEvent, leads, leadSource ? { leadSource } : {});
    await store.addMany(jobs.filter(job=>!knownJobs.some(known=>(known.status==="sent"||known.deliveryUncertain)&&known.dueAt===job.dueAt)).map(job=>({...job,...(series?{parentSeriesId:series.eventId}:{})})));
  }
}

// 规范化飞书返回的规则字段顺序，不能把未确认或不同的重复规则登记为本地提醒。
function canonicalRule(rule:string):string{const fields=rule.replace(/^RRULE:/i,"").toUpperCase().split(";").filter(Boolean);if(!fields.some(f=>f.startsWith("INTERVAL=")))fields.push("INTERVAL=1");return fields.map(f=>f.startsWith("BYDAY=")?"BYDAY="+f.slice(6).split(",").sort().join(","):f).sort().join(";");}
// 修改一个重复实例时沿用该实例已知提前量，不能误取消整组或留下旧时刻提醒。
function matchesUpdatedInstance(job:WechatReminderJob,eventId:string):boolean{if(job.eventId===eventId)return true;if(!job.recurringSeriesId?.endsWith("_0")||!job.occurrenceStart)return false;const date=job.occurrenceStart.replace(" ","T");const stamp=Math.floor(Date.parse(date+(date.length===16?":00":"")+"+08:00")/1000);return eventId===job.recurringSeriesId.slice(0,-1)+stamp;}

// 供应商实例编号携带原始时刻，窗口外实例也必须记录排除，防止旧时刻日后被重新生成。
function belongsToSeriesInstance(seriesId:string,eventId:string):boolean{const prefix=(seriesId.endsWith('_0')?seriesId.slice(0,-2):seriesId)+'_';if(!eventId.startsWith(prefix))return false;const suffix=eventId.slice(prefix.length);return /^-?\d+$/.test(suffix)&&Number.isSafeInteger(Number(suffix))&&Number(suffix)!==0;}
