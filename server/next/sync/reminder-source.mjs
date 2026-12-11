// 微信提醒发送前核对已映射的真实日程，模块只决定本次是否允许发送，不更改提醒任务。
import { instant } from "../../calendar-connectors/time.mjs";
import { COLLECTIONS, scopeValue, canonical, hash } from "./contracts.mjs";
import { all } from "./store.mjs";

// 宿主可以传入个人仓库减少状态接口读取，所有查询仍受当前个人范围约束。
export function createMirrorReminderGuard({
  sync,
  calendarDirectory,
  repository,
} = {}) {
  if (
    !calendarDirectory?.bindAdapter ||
    (!repository && (!sync?.list || !sync?.status))
  )
    throw new TypeError("镜像提醒核对需要同步映射和日历目录。");
  // 直接仓库和公开状态接口返回相同的来源关系，不缓存跨轮授权结果。
  async function inventory(scope) {
    if (repository) {
      const links = (await all(repository, scope, COLLECTIONS.links)).map(
        (row) => ({ id: row.id, ...row.data }),
      );
      if (!links.length)
        return { links, pairs: new Map(), conflicts: [], operations: [] };
      const pairs = new Map(
        (await all(repository, scope, COLLECTIONS.pairs)).map((row) => [
          row.id,
          row.data,
        ]),
      );
      return {
        links,
        pairs,
        conflicts: (await all(repository, scope, COLLECTIONS.conflicts)).map(
          (row) => ({ id: row.id, ...row.data }),
        ),
        operations: (await all(repository, scope, COLLECTIONS.operations)).map(
          (row) => ({ id: row.id, ...row.data }),
        ),
      };
    }
    const pairs = await sync.list(scope),
      links = [],
      conflicts = [],
      operations = [];
    for (const pair of pairs) {
      const status = await sync.status(scope, pair.pairId);
      links.push(...status.links);
      conflicts.push(...status.conflicts);
      operations.push(...status.operations);
    }
    return {
      links,
      pairs: new Map(pairs.map((pair) => [pair.pairId, pair])),
      conflicts,
      operations,
    };
  }
  // 历史提醒可能保存原生编号，只用已存来源引用与日历归属进行精确换算。
  async function mappings(scope, eventId, state) {
    const direct = [];
    for (const link of state.links)
      for (const side of ["left", "right"])
        if (link[side + "Id"] === eventId) direct.push({ link, side });
    if (direct.length || !repository) return direct;
    const rows = await all(repository, scope, "calendar-references"), nativeRows = [...state.pairs.values()].some(pair => pair.nativeSeriesVersion === 1) ? await all(repository, scope, "calendar-sync-references") : [];
    // 同一来源在两类引用中只算一次，原生配对只读核对也能找到旧原生编号。
    const refs = [...new Map([...rows, ...nativeRows].map(row => [JSON.stringify([row.id, row.data.calendarId, row.data.externalId]), row])).values()].filter(row => row.data.externalId === eventId), found = [];
    for (const ref of refs)
      for (const link of state.links)
        for (const side of ["left", "right"])
          if (
            link[side + "Id"] === ref.id &&
            state.pairs.get(link.pairId)?.[side]?.calendarId ===
              ref.data.calendarId
          )
            found.push({ link, side });
    return found;
  }
  // 每个来源只能通过自己绑定的日历核对，列表缺项不作为删除证据。
  async function actual(scope, pair, side, eventId) {
    if (!eventId) return { kind: "unknown" };
    const calendar = pair[side], method = pair.nativeSeriesVersion === 1 ? 'bindSyncAdapter' : 'bindAdapter';
    if (typeof calendarDirectory[method] !== 'function') return { kind: 'unknown' };
    const adapter = await calendarDirectory[method](scope, {
        target: calendar.calendarId,
        readTargets: [calendar.calendarId],
      }),
      status = await adapter.getEventStatus?.(eventId);
    if (status?.ok && status.status === "absent" && status.definitive === true)
      return { kind: "deleted" };
    if (
      status?.ok &&
      status.status === "present" &&
      status.event?.id === eventId
    ) {
      try {
        const value = canonical(status.event, calendar.timezone);
        return { kind: "present", value, fingerprint: hash(value) };
      } catch {
        return { kind: "unknown" };
      }
    }
    return { kind: "unknown" };
  }
  // 没有镜像关系的旧提醒继续沿用原发送逻辑；已映射但无法核对时只暂缓本轮。
  return async function check(scope, job) {
    try {
      scope = scopeValue(scope);
      if (typeof job?.eventId !== "string" || !job.eventId)
        return { allow: true };
      const state = await inventory(scope),
        found = await mappings(scope, job.eventId, state);
      if (!found.length) return { allow: true };
      if (found.length !== 1)
        return { allow: false, reason: "mirror_mapping_ambiguous" };
      const { link, side } = found[0],
        pair = state.pairs.get(link.pairId);
      if (!pair) return { allow: false, reason: "mirror_mapping_unknown" };
      if (
        link.state === "conflict" ||
        state.conflicts.some(
          (item) => item.linkId === link.id && item.state === "open",
        )
      )
        return { allow: false, reason: "mirror_conflict" };
      if (
        link.state === "pending" ||
        state.operations.some(
          (item) =>
            item.linkId === link.id &&
            ["inflight", "uncertain"].includes(item.state),
        )
      )
        return { allow: false, reason: "mirror_write_unverified" };
      const source = await actual(scope, pair, side, link[side + "Id"]);
      if (source.kind === "deleted")
        return { allow: false, reason: "mirror_source_deleted" };
      if (source.kind !== "present")
        return { allow: false, reason: "mirror_source_unknown" };
      let start;
      try {
        start = instant(job.start, pair[side].timezone);
      } catch {
        return { allow: false, reason: "mirror_job_unknown" };
      }
      if (source.value.title !== job.title || source.value.start !== start)
        return { allow: false, reason: "mirror_source_changed" };
      // 保留两项表示用户不再让这两项自动跟随，原来源经过核对后可以继续提醒。
      if (link.state === "excluded") return { allow: true };
      const other = side === "left" ? "right" : "left",
        mirror = await actual(scope, pair, other, link[other + "Id"]);
      if (mirror.kind !== "present")
        return {
          allow: false,
          reason:
            mirror.kind === "deleted"
              ? "mirror_counterpart_deleted"
              : "mirror_source_unknown",
        };
      if (
        source.value.title !== mirror.value.title ||
        source.value.start !== mirror.value.start
      )
        return { allow: false, reason: "mirror_pending_change" };
      if (
        source.fingerprint !== link[side + "Fingerprint"] &&
        mirror.fingerprint !== link[other + "Fingerprint"] &&
        source.fingerprint !== mirror.fingerprint
      )
        return { allow: false, reason: "mirror_conflict" };
      return { allow: true };
    } catch {
      return { allow: false, reason: "mirror_source_unknown" };
    }
  };
}
