// 业务回复边界：旧微信工具合同、内部动作和回执共用固定拒绝与业务追问。

import { calendarDayInterval } from "../calendar/time-interval.js";
import { localTime } from "../calendar/zoned-time.js";
import { validUnqualifiedStartTime } from "../contract/clarify-draft.js";
import { naturalDateLabel, type CalendarEventFormatOptions } from "../reply/event-format.js";

export type BusinessQuestionContext = CalendarEventFormatOptions & { title?: string; date?: string; startTime?: string; endTime?: string; unqualifiedStartTime?: string; presentation?: "wechat" | "standalone" };

export const SCOPE_DECLINE_REPLY = "我只处理日程、待办、提醒和一天规划。你可以告诉我需要安排什么。";

export const BUSINESS_MISSING_FIELDS = [
  "title", "date", "startTime", "endTime", "target", "patch", "briefingType",
  "confirmed", "optionNumber", "durationMinutes", "preferredWindow", "recurrence",
  "operation", "timeAdjustment", "timePeriod", "intent", "query", "range", "items", "itemNumber", "itemChanges", "group",
] as const;

export const BUSINESS_SETTINGS_TOPICS = ["reminder", "calendar", "memory"] as const;

// 只接受已知业务字段，拒绝把自由文字或管理请求装进 missing。
export function normalizeBusinessMissing(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > BUSINESS_MISSING_FIELDS.length) return null;
  if (!value.every((item) => typeof item === "string" && (BUSINESS_MISSING_FIELDS as readonly string[]).includes(item))) return null;
  return [...new Set(value as string[])];
}

// 根据业务字段生成问句，不使用模型提供的自由回复。
export function businessQuestionForMissing(fields: string[], context?: BusinessQuestionContext): string {
  // 未知内容先问清，不能在事项还不完整时先催确认。
  if(fields.length>1)fields=fields.filter(field=>field!=="confirmed");
  if (context) {
    const contextual = contextualBusinessQuestion(fields, context);
    if (contextual) return contextual;
  }
  if (fields.includes("date") && fields.includes("startTime")) return "这个日程是哪天几点？";
  const questions: Record<string, string> = {
    title: "请告诉我要记录的事项。",
    date: "这个日程是哪一天？",
    startTime: "这个日程几点开始？",
    endTime: "这个日程几点结束？",
    target: "你想处理哪一个日程或待办？",
    patch: "你想怎样修改这个日程或待办？",
    timeAdjustment: "你想把整场推迟，还是延长结束时间？",
    timePeriod: "上午、下午还是晚上？",
    intent: "你想记下这件事，还是查询或修改已有安排？",
    briefingType: "你想看早报还是晚报？",
    confirmed: "请确认是否执行当前待确认的安排。",
    optionNumber: context?.presentation === "wechat" ? "你想用哪一套时间安排？" : "你想选择第几个推荐方案？",
    durationMinutes: "这个事项需要多长时间？",
    preferredWindow: "你希望安排在哪个时段？",
    recurrence: "这个日程或提醒需要怎样重复？",
    operation: "你想查看、修改还是完成这个待办？",
    query: "你想查哪一天或哪个日期范围的日程？",
    range: "你想查哪个日期范围的日程？",
    items: "请告诉我需要安排哪些事项。",
    itemNumber: "你想处理列表中的第几项？",
    itemChanges: "你想怎样修改当前推荐的事项？",
    group: "你指的是待推进、待安排还是待提醒？",
  };
  return questions[fields[0]] || "请补充这个日程或待办的关键信息。";
}

// 业务设置只允许提醒、日历和待办偏好说明。
export function isBusinessSettingsTopic(value: unknown): value is typeof BUSINESS_SETTINGS_TOPICS[number] {
  return typeof value === "string" && (BUSINESS_SETTINGS_TOPICS as readonly string[]).includes(value);
}

// 新回复只引用已知标题日期，追问真正缺少的字段；旧调用仍保留原问句。
function contextualBusinessQuestion(fields: string[], context: BusinessQuestionContext): string | undefined {
  const title = context.title && context.title.length <= 500 ? "“" + context.title.replace(/\s+/g, " ").trim() + "”" : undefined;
  const needed = fields.filter(field => !["title", "date", "startTime", "endTime"].includes(field) || !context[field as "title" | "date" | "startTime" | "endTime"]);
  if (needed.includes("timePeriod") && needed.every(field => field === "timePeriod" || field === "date")) {
    return timePeriodQuestion(context, title);
  }
  if (!title) return undefined;
  const subject = context.date ? naturalDateLabel(context.date, context) + "的" + title : title;
  if (needed.includes("confirmed")) return `你确认要把${subject}写入日历吗？`;
  if (needed.includes("date") && needed.includes("startTime")) return `${title}安排在哪天几点？`;
  if (needed.length !== 1) return undefined;
  if (needed[0] === "date") return `${title}${context.startTime ? "（" + context.startTime + "）" : ""}安排在哪一天？`;
  if (needed[0] === "startTime") return `${subject}几点开始？`;
  if (needed[0] === "endTime") return `${subject}几点结束？`;
  if (needed[0] === "intent") return `你想记下${title}，还是查询或修改已有安排？`;
  if (needed[0] === "durationMinutes") return `${subject}需要多长时间？`;
  return undefined;
}

// 只根据草案里尚未定时段的钟点给出选项，不把候选时刻写回草案。
function timePeriodQuestion(context: BusinessQuestionContext, title?: string): string {
  const { date, unqualifiedStartTime: clock, now, timezone = "Asia/Shanghai" } = context;
  const subject = title ? title + "是" : "你说的是";
  const fallback = (date && title ? naturalDateLabel(date, context) + "的" : "") + subject + "上午、下午还是晚上？";
  if (!validUnqualifiedStartTime(clock) || context.startTime) return fallback;

  let local: string | undefined;
  try {
    if (now) local = localTime(now, timezone);
  } catch {
    return fallback;
  }
  const today = local?.slice(0, 10);
  if (date && (!calendarDayInterval(date) || (today && date < today))) {
    return (title || "这件事") + "想安排在哪天几点？";
  }

  const hour = Number(clock.slice(0, 2));
  const minute = Number(clock.slice(3));
  const point = " " + hour + " 点" + (minute === 30 ? "半" : minute ? " " + minute + " 分" : "");
  const early = (hour <= 6 || hour === 12 ? "凌晨" : "上午") + point;
  const late = (hour === 12 ? "中午" : hour < 6 ? "下午" : hour === 6 ? "傍晚" : "晚上") + point;

  // 已指定未来日期时，两个选项都要落在同一天。
  if (date && date !== today) {
    const gap = today ? (Date.parse(date) - Date.parse(today)) / 86400000 : undefined;
    const day = gap === 1 ? "明天" : gap === 2 ? "后天" : naturalDateLabel(date, context);
    return subject + day + early + "，还是" + late + "？";
  }
  if (!local || local.length < 16) return subject + early + "，还是" + late + "？";

  // 今天过了一个候选就顺延到次日。使用会话时区，不用宿主机本地时间。
  const elapsed = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
  const first = (hour % 12) * 60 + minute;
  if (elapsed < first) return subject + "今天" + early + "，还是" + late + "？";
  if (elapsed < first + 720) {
    const remaining = hour >= 7 && hour <= 11 ? "今晚" + point : "今天" + late;
    return subject + remaining + "，还是明天" + early + "？";
  }
  return subject + "明天" + early + "，还是" + late + "？";
}
