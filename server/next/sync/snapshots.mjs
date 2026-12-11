// 两端读取必须明确完成；窗口外的旧映射另外核对来源编号，避免误删移走的日程。
import { canonical, hash, SyncError } from "./contracts.mjs";
// 只保留同步字段及明确的不支持原因，避免把供应商错误正文写入仓库。
export function entry(event, timezone, {extended=false}={}) {
  try {
    if(!extended && (event.allDay || /^\d{4}-\d{2}-\d{2}$/.test(event.start||'')))throw new SyncError('UNSUPPORTED_ALL_DAY','这份旧配对尚未确认全天日程复制。');
    if(!extended && (event.recurrence || event.seriesId || event.recurrenceId))throw new SyncError('UNSUPPORTED_RECURRENCE','这份旧配对尚未确认整组重复日程复制。');
    const value = canonical(event, timezone,{extended});
    return { id: event.id, value, fingerprint: hash(value) };
  } catch (error) {
    return { id: event?.id || "invalid", error: error.code || "INVALID_EVENT" };
  }
}
// 每个适配器只绑定单个已授权的日历，完整读取失败时不继续写入。
export async function readSides(directory, scope, pair, beforeWrite) {
  const result = {}, extended=pair.nativeSeriesVersion===1;
  if(extended && typeof directory.bindSyncAdapter!=='function')throw new SyncError('EXTENDED_SYNC_UNAVAILABLE','原生系列同步通道尚未就绪，本轮没有写入。');
  for (const side of ["left", "right"]) {
    const calendar = pair[side],
      adapter = await directory[extended?'bindSyncAdapter':'bindAdapter'](scope, {
        target: calendar.calendarId,
        readTargets: [calendar.calendarId],
        ...(beforeWrite ? { beforeWrite } : {}),
      });
    const response = await adapter.listEvents({ range: pair.range });
    if (
      !response?.ok ||
      response.complete !== true ||
      !Array.isArray(response.data) ||
      response.data.length > 2000
    )
      throw new SyncError(
        "INCOMPLETE_READ",
        "日历没有完整读完，本轮没有提交同步。",
      );
    const events = response.data.map((event) =>
      entry(event, calendar.timezone,{extended}),
    );
    if (
      events.some((event) => event.id === "invalid") ||
      new Set(events.map((event) => event.id)).size !== events.length
    )
      throw new SyncError(
        "INVALID_INVENTORY",
        "日历返回的来源编号不完整或重复。",
      );
    result[side] = {
      adapter,
      events,
      map: new Map(events.map((event) => [event.id, event])),
    };
  }
  return result;
}
// 只有来源明确证明删除后才传播删除，日期窗口缺失只触发额外查询。
export async function currentEntry(ctx, side, eventId) {
  if (!eventId) return { absent: true, definitive: true };
  const snapshot = ctx.sides[side],
    found = snapshot.map.get(eventId);
  if (found) return found;
  let result;
  try {
    result = ctx.confirmAbsent
      ? await ctx.confirmAbsent({
          scope: ctx.scope,
          calendarId: ctx.pair[side].calendarId,
          eventId,
          adapter: snapshot.adapter,
        })
      : await snapshot.adapter.getEventStatus?.(eventId);
  } catch {
    return { id: eventId, error: "ABSENCE_UNVERIFIED" };
  }
  if (result?.ok && result.status === "present" && result.event?.id === eventId)
    return entry(result.event, ctx.pair[side].timezone,{extended:ctx.pair.nativeSeriesVersion===1});
  if (result?.ok && result.status === "absent" && result.definitive === true)
    return { id: eventId, absent: true, definitive: true };
  return { id: eventId, error: "ABSENCE_UNVERIFIED" };
}
// 相同旧事项只生成线性待核对关系，不把两边重复数量相乘。
export function duplicateCandidates(left, right) {
  const groups = new Map(),
    pairs = [];
  for (const side of ["left", "right"])
    for (const event of side === "left" ? left : right) {
      if (event.error) continue;
      const group = groups.get(event.fingerprint) || { left: [], right: [] };
      group[side].push(event);
      groups.set(event.fingerprint, group);
    }
  for (const group of groups.values())
    if (group.left.length && group.right.length) {
      for (const event of group.left) pairs.push([event, group.right[0]]);
      for (const event of group.right.slice(1))
        pairs.push([group.left[0], event]);
    }
  return pairs;
}
// 预览只展示计数和待处理来源编号，现有相似项不会按名称自动配对。
export function previewSummary(sides) {
  const issues = [],
    supported = { left: 0, right: 0 };
  for (const side of ["left", "right"])
    for (const event of sides[side].events)
      if (event.error)
        issues.push({ side, eventId: event.id, code: event.error });
      else supported[side]++;
  return {
    supported,
    unsupported: issues,
    unsupportedCount: issues.length,
    unsupportedByCode: Object.fromEntries([...new Set(issues.map(item => item.code))].map(code => [code, issues.filter(item => item.code === code).length])),
    possibleDuplicates: duplicateCandidates(
      sides.left.events,
      sides.right.events,
    ).map(([left, right]) => ({ leftId: left.id, rightId: right.id })),
    wholeSeries: Object.fromEntries(['left','right'].map(side=>[side,sides[side].events.filter(event=>!event.error&&event.value?.recurrence).length])),
    warning: ['left','right'].some(side=>sides[side].events.some(event=>!event.error&&event.value?.recurrence)) ? '重复日程按整组复制，包含日期范围外的实例；相似旧日程需要手动核对。' : '相似旧日程需要手动核对，复制不包含参会人和提醒。',
  };
}
