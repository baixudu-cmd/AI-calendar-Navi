// 冲突处理单独核对用户看到的版本，避免一次选择覆盖后来发生的修改。
import {
  COLLECTIONS,
  SyncError,
  scopeValue,
  identifier,
  entryToken,
} from "./contracts.mjs";
import { all, save, claim, release } from "./store.mjs";
import { currentEntry } from "./snapshots.mjs";
import { write, conflict } from "./engine.mjs";
// 宿主只注入已经绑定个人范围的读取和执行上下文。
export function createConflictResolver({
  repository,
  pairRow,
  context,
  now,
  leaseMs,
}) {
  return async function resolveConflict(
    scope,
    pairId,
    conflictId,
    { revision, choice, confirmed } = {},
  ) {
    scope = scopeValue(scope);
    identifier(conflictId);
    if (
      confirmed !== true ||
      !Number.isSafeInteger(revision) ||
      !["left", "right", "link", "keep_both"].includes(choice)
    )
      throw new SyncError(
        "CONFIRMATION_REQUIRED",
        "请先核对双方日程，再明确选择处理方式。",
      );
    const pair = await pairRow(scope, pairId);
    if (pair.data.state !== "active")
      throw new SyncError("NOT_ACTIVE", "请先恢复这组日历同步。");
    const lease = await claim(repository, scope, pairId, now(), leaseMs);
    try {
      const row = await repository.read(
        scope,
        COLLECTIONS.conflicts,
        conflictId,
      );
      if (
        !row ||
        row.data.pairId !== pairId ||
        row.data.state !== "open" ||
        row.revision !== revision
      )
        throw new SyncError(
          "CONFLICT_CHANGED",
          "待处理事项发生变化，请重新查看。",
        );
      const link = await repository.read(
        scope,
        COLLECTIONS.links,
        row.data.linkId,
      );
      if (!link) throw new SyncError("NOT_FOUND", "同步来源映射缺失。");
      const pending = (
        await all(repository, scope, COLLECTIONS.operations)
      ).some(
        (item) =>
          item.data.pairId === pairId &&
          ["inflight", "uncertain"].includes(item.data.state),
      );
      if (pending)
        throw new SyncError(
          "WRITE_RESULT_UNVERIFIED",
          "请先核对上次操作是否已经完成。",
        );
      const ctx = await context(scope, pairId, lease, pair.data);
      ctx.writeAttempt = conflictId + ":" + revision;
      ctx.resolvingConflict = { id: conflictId, choice };
      const left = await currentEntry(ctx, "left", link.data.leftId),
        right = await currentEntry(ctx, "right", link.data.rightId);
      if (
        entryToken(left) !== entryToken(row.data.left) ||
        entryToken(right) !== entryToken(row.data.right)
      ) {
        const newId = await conflict(
          ctx,
          row.data.kind,
          { ...link.data, id: link.id },
          left,
          right,
        );
        await save(
          repository,
          scope,
          COLLECTIONS.conflicts,
          conflictId,
          (old) => ({ ...old, state: "superseded", replacedBy: newId }),
        );
        return {
          resolved: false,
          reason: "CONFLICT_CHANGED",
          conflictId: newId,
        };
      }
      if (left.error || right.error)
        throw new SyncError("UNSUPPORTED_EVENT", "这项日程暂不能自动处理。");
      if (choice !== "keep_both") {
        const links = await all(repository, scope, COLLECTIONS.links);
        if (
          links.some(
            (item) =>
              item.id !== link.id &&
              item.data.state === "linked" &&
              (item.data.leftId === link.data.leftId ||
                item.data.rightId === link.data.rightId),
          )
        )
          throw new SyncError("ALREADY_LINKED", "其中一项已经关联其他日程。");
      }
      const settle = async (next) =>
        repository.transaction(scope, async (tx) => {
          const old = await tx.get(COLLECTIONS.links, link.id),
            item = await tx.get(COLLECTIONS.conflicts, conflictId);
          if (item?.data.state !== "open" || item.revision !== revision)
            throw new SyncError(
              "CONFLICT_CHANGED",
              "待处理事项发生变化，请重新查看。",
            );
          await tx.put(
            COLLECTIONS.links,
            link.id,
            { ...old.data, ...next },
            { expectedRevision: old.revision },
          );
          await tx.put(
            COLLECTIONS.conflicts,
            conflictId,
            { ...item.data, state: "resolved", choice, resolvedAt: now() },
            { expectedRevision: item.revision },
          );
        });
      if (choice === "link") {
        if (
          left.absent ||
          right.absent ||
          left.fingerprint !== right.fingerprint
        )
          throw new SyncError(
            "NOT_IDENTICAL",
            "请先核对两项内容，只有完全相同的事项才能手动关联。",
          );
        const links = await all(repository, scope, COLLECTIONS.links);
        if (
          links.some(
            (item) =>
              item.id !== link.id &&
              item.data.state === "linked" &&
              (item.data.leftId === left.id || item.data.rightId === right.id),
          )
        )
          throw new SyncError("ALREADY_LINKED", "其中一项已经关联其他日程。");
        await settle({
          state: "linked",
          leftFingerprint: left.fingerprint,
          rightFingerprint: right.fingerprint,
        });
      } else if (choice === "keep_both") await settle({ state: "excluded" });
      else {
        const sourceSide = choice,
          source = choice === "left" ? left : right,
          target = choice === "left" ? right : left;
        if (source.absent && target.absent) await settle({ state: "deleted" });
        else {
          await write(
            ctx,
            { ...link.data, id: link.id },
            source.absent ? "delete" : target.absent ? "create" : "update",
            sourceSide,
            source,
            target,
          );
          if (
            ctx.result.uncertain ||
            ctx.result.conflicts ||
            ctx.result.blocked ||
            ctx.result.deferred
          )
            return ctx.result;
        }
      }
      await save(
        repository,
        scope,
        COLLECTIONS.conflicts,
        conflictId,
        (old) => ({ ...old, state: "resolved", choice, resolvedAt: now() }),
      );
      return { resolved: true, ...ctx.result };
    } finally {
      await release(repository, scope, pairId, lease);
    }
  };
}
