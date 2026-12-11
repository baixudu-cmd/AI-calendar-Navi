// 微信查询只折叠已经确认关联且内容相同的镜像，冲突和相似旧日程继续分别显示。
import { COLLECTIONS, scopeValue, fingerprint } from "./contracts.mjs";
import { all } from "./store.mjs";
// 输入仍使用现有日历事件编号；投影只减少副本，不改动来源或提醒。
export function createProjector({ repository }) {
  return async function projectEvents(
    scope,
    events,
    { preferCalendarId, viewTimezone } = {},
  ) {
    scope = scopeValue(scope);
    if (!Array.isArray(events)) throw new TypeError("日历投影需要日程数组。");
    const pairs = new Map(
        (await all(repository, scope, COLLECTIONS.pairs)).map((row) => [
          row.id,
          row.data,
        ]),
      ),
      links = await all(repository, scope, COLLECTIONS.links),
      byId = new Map(events.map((event) => [event.id, event])),
      hidden = new Set(),
      mirrors = [];
    for (const row of links) {
      const link = row.data,
        pair = pairs.get(link.pairId);
      if (link.state !== "linked" || !pair) continue;
      const left = byId.get(link.leftId),
        right = byId.get(link.rightId);
      if (!left || !right) continue;
      let equal = false;
      try {
        equal =
          fingerprint(left, viewTimezone ?? pair.left.timezone) ===
          fingerprint(right, viewTimezone ?? pair.right.timezone);
      } catch {
        continue;
      }
      if (!equal) continue;
      const chosen = preferCalendarId === pair.right.calendarId ? right : left,
        other = chosen === left ? right : left;
      hidden.add(other.id);
      mirrors.push({
        eventId: chosen.id,
        mirrorEventId: other.id,
        pairId: link.pairId,
        leftCalendarId: pair.left.calendarId,
        rightCalendarId: pair.right.calendarId,
      });
    }
    return {
      events: events.filter((event) => !hidden.has(event.id)),
      duplicatesFolded: hidden.size,
      mirrors,
    };
  };
}
