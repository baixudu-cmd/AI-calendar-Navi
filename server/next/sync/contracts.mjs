// 镜像只转换明确支持的业务字段；时刻比较使用绝对时间，不读取服务器本地时区。
import { createHash } from "node:crypto";
import { zonedParts } from "../../calendar-connectors/time.mjs";
import {timeFields,seriesFields} from './series-contracts.mjs';
import {
  scopeValue,
  internalId,
  queryValue,
  timezoneValue,
} from "../connectors/contracts.mjs";
export { scopeValue };
export const COLLECTIONS = Object.freeze({
  pairs: "calendar-sync-pairs",
  links: "calendar-sync-links",
  operations: "calendar-sync-operations",
  conflicts: "calendar-sync-conflicts",
  leases: "calendar-sync-leases",
});
export class SyncError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SyncError";
    this.code = code;
  }
}
// 业务对象的稳定编号不包含用户日程正文。
export function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
// 滚动范围只接受明确的有界天数和时区，不能从请求中扩大扫描到无限历史。
export function rollingWindow(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !["mode", "pastDays", "futureDays", "timezone"].includes(key)) || value.mode !== "rolling" || !Number.isInteger(value.pastDays) || value.pastDays < 0 || value.pastDays > 30 || !Number.isInteger(value.futureDays) || value.futureDays < 1 || value.futureDays > 335 || value.pastDays + value.futureDays + 1 > 366 || typeof value.timezone !== "string") throw new SyncError("INVALID_PAIR", "请选择有效的滚动天数和日历时区。");
  return { mode: "rolling", pastDays: value.pastDays, futureDays: value.futureDays, timezone: timezoneValue(value.timezone) };
}
// 按指定时区取得当天日期，再对日期加减天数，夏令时不会改变窗口边界。
export function windowRange(window, now) {
  window = rollingWindow(window);
  if (!Number.isSafeInteger(now) || now < 0) throw new SyncError("INVALID_CLOCK", "同步时钟无效。");
  const day = zonedParts(now, window.timezone), today = Date.UTC(day.year, day.month - 1, day.day);
  const date = offset => new Date(today + offset * 86400000).toISOString().slice(0, 10);
  return { startDate: date(-window.pastDays), endDate: date(window.futureDays) };
}
// 配对只接受已经登记的两个目录与明确有限的日期范围。
export function pairInput(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).some(
      (key) =>
        !["leftCalendarId", "rightCalendarId", "range", "window", "name"].includes(key),
    )
  )
    throw new SyncError("INVALID_PAIR", "请明确要同步的两个日历和日期范围。");
  const leftCalendarId = internalId(input.leftCalendarId),
    rightCalendarId = internalId(input.rightCalendarId);
  if (leftCalendarId === rightCalendarId)
    throw new SyncError("INVALID_PAIR", "需要两个不同的日历。");
  if ((input.range !== undefined) === (input.window !== undefined)) throw new SyncError("INVALID_PAIR", "请选择固定日期或滚动范围中的一种。");
  const selected = input.window !== undefined ? { window: rollingWindow(input.window) } : { range: queryValue({ range: input.range }).query.range };
  if (
    input.name !== undefined &&
    (typeof input.name !== "string" ||
      !input.name.trim() ||
      input.name.length > 120)
  )
    throw new SyncError("INVALID_PAIR", "同步名称无效。");
  return {
    leftCalendarId,
    rightCalendarId,
    ...selected,
    ...(input.name ? { name: input.name.trim() } : {}),
  };
}
// 目录归属与写权限由现有日历目录核对，飞书与CalDAV必须各一个。
export function pairCalendars(calendars, input) {
  const left = calendars.find((item) => item.id === input.leftCalendarId),
    right = calendars.find((item) => item.id === input.rightCalendarId);
  if (
    !left ||
    !right ||
    new Set([left.provider, right.provider]).size !== 2 ||
    ![left, right].every(
      (item) =>
        ["feishu", "caldav"].includes(item.provider) &&
        item.writable &&
        item.capabilities?.create &&
        item.capabilities?.update &&
        item.capabilities?.delete,
    )
  )
    throw new SyncError(
      "UNSUPPORTED_PAIR",
      "请选择自己可读写的飞书和苹果CalDAV日历。",
    );
  return Object.fromEntries(
    [
      ["left", left],
      ["right", right],
    ].map(([side, item]) => [
      side,
      {
        calendarId: item.id,
        provider: item.provider,
        timezone: timezoneValue(item.timezone),
        name: item.name,
      },
    ]),
  );
}
// 普通时刻沿用原版本；全天保留日期，原生系列保留时区与完整例外。
export function canonical(event, timezone, {extended=false}={}) {
  // 只有明确确认过的原生复制允许全天与系列，原提醒核对继续沿用普通事项合同。
  if(!extended && (event?.allDay || /^\d{4}-\d{2}-\d{2}$/.test(event?.start||'')))throw new SyncError('UNSUPPORTED_ALL_DAY','这条路径不处理全天日程。');
  if(!extended && (event?.recurrence || event?.seriesId || event?.recurrenceId || event?.exceptions?.length))throw new SyncError('UNSUPPORTED_RECURRENCE','这条路径不处理整组重复日程。');
  if (
    !event ||
    typeof event.id !== "string" ||
    !event.id ||
    event.id.length > 4096 ||
    typeof event.title !== "string" ||
    !event.title.trim()
  )
    throw new SyncError("INVALID_EVENT", "同步读取的日程缺少有效编号或标题。");
  if (event.recurrenceId || event.seriesId && event.seriesId !== event.id)
    throw new SyncError(
      "UNSUPPORTED_RECURRENCE",
      "同步需要完整系列，不能把展开实例冒充整个系列。",
    );
  if (!event.end)
    throw new SyncError("END_REQUIRED", "日程没有明确结束时刻，尚未镜像。");
  const times = timeFields(event,event.timezone||timezone), {start,end}=times;
  for (const key of ["title", "notes", "location"])
    if (
      event[key] !== undefined &&
      (typeof event[key] !== "string" || event[key].length > 2000)
    )
      throw new SyncError(
        "UNSUPPORTED_FIELD",
        "日程文本字段超出镜像支持范围。",
      );
  return {
    title: event.title,
    start,
    end,
    notes: event.notes || "",
    location: event.location || "",
    busy: event.busy !== false,
    ...(times.allDay ? {allDay:true} : {}),
    ...(event.recurrence ? seriesFields(event,timezone) : {}),
  };
}
// 相同内容的比较不依赖供应商编号或修改时间，也不比较两边各自的提醒设置。
export function fingerprint(event, timezone, options) {
  return hash(canonical(event, timezone, options));
}
// 创建副本不复制参会人或本地提醒，防止邀请外发及镜像重复响铃。
export function draft(value, timezone, { creating = false } = {}) {
  const clock = (stamp) => {
    const p = zonedParts(stamp, timezone),
      pad = (n) => String(n).padStart(2, "0");
    return {
      date: p.year + "-" + pad(p.month) + "-" + pad(p.day),
      time: pad(p.hour) + ":" + pad(p.minute),
    };
  };
  const start = clock(value.start),
    end = clock(value.end);
  return {
    title: value.title,
    date: start.date,
    startTime: start.time,
    endDate: end.date,
    endTime: end.time,
    notes: value.notes,
    location: value.location,
    busy: value.busy,
    ...(creating ? { reminderMinutes: [] } : {}),
  };
}
// 对整个已读目录生成确认摘要，字段发生变化后旧预览不能直接启用。
export function inventoryDigest(sides) {
  return hash(
    Object.fromEntries(
      ["left", "right"].map((side) => [
        side,
        sides[side].events
          .map((event) => ({
            id: event.id,
            value: event.value,
            error: event.error,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      ]),
    ),
  );
}
// 调用者不能从任意文本指定存储对象或无限扫描参数。
export function identifier(value) {
  if (typeof value !== "string" || !/^sync_[a-f0-9-]{20,80}$/.test(value))
    throw new SyncError("INVALID_ID", "同步记录编号无效。");
  return value;
}

// 修改只提交发生变化的字段，避免把原本为空的飞书备注再次作为清空操作提交。
export function patchDraft(source, target, timezone) {
  const full = draft(source, timezone),
    patch = {};
  for (const key of ["title", "notes", "location", "busy"])
    if (source[key] !== target[key]) patch[key] = full[key];
  if (source.start !== target.start || source.end !== target.end)
    for (const key of ["date", "startTime", "endDate", "endTime"])
      patch[key] = full[key];
  return patch;
}
// 状态比较只使用固定顺序的业务版本，不依赖JSONB返回的对象键顺序。
export function entryToken(value) {
  return hash([
    value.id || null,
    value.fingerprint || null,
    value.error || null,
    value.absent === true,
    value.definitive === true,
  ]);
}
