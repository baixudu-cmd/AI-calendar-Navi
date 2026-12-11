// 镜像执行器在供应商调用前保存操作意图，发生超时或中断后交由核对入口处理。
import { randomUUID } from "node:crypto";
import {
  COLLECTIONS,
  SyncError,
  hash,
  draft,
  patchDraft,
  canonical,
  entryToken,
} from "./contracts.mjs";
import { all, save, recordId, assertClaim } from "./store.mjs";
import { currentEntry, duplicateCandidates } from "./snapshots.mjs";
// 冲突保存双方当时的版本，用户确认前不采用最后写入覆盖。
export async function conflict(ctx, kind, link, left, right) {
  let id = recordId(
    ctx.pairId,
    kind,
    link.id,
    entryToken(left),
    entryToken(right),
  );
  await ctx.repository.transaction(ctx.scope, async (tx) => {
    const previous = await tx.get(COLLECTIONS.links, link.id),
      existing = await tx.get(COLLECTIONS.conflicts, id);
    if (existing && existing.data.state !== "open")
      id = recordId(id, randomUUID());
    const row =
      id === existing?.id ? existing : await tx.get(COLLECTIONS.conflicts, id);
    if (previous?.data.conflictId && previous.data.conflictId !== id) {
      const older = await tx.get(
        COLLECTIONS.conflicts,
        previous.data.conflictId,
      );
      if (older?.data.state === "open")
        await tx.put(
          COLLECTIONS.conflicts,
          older.id,
          { ...older.data, state: "superseded", replacedBy: id },
          { expectedRevision: older.revision },
        );
    }
    if (!row)
      await tx.put(
        COLLECTIONS.conflicts,
        id,
        {
          pairId: ctx.pairId,
          kind,
          linkId: link.id,
          left,
          right,
          state: "open",
          createdAt: ctx.now(),
        },
        { expectedRevision: 0 },
      );
    await tx.put(
      COLLECTIONS.links,
      link.id,
      { ...previous?.data, ...link, state: "conflict", conflictId: id },
      { expectedRevision: previous?.revision || 0 },
    );
  });
  ctx.result.conflicts++;
  return id;
}
// 操作一旦开始就不自动重发，除非已确定本轮没有提交任何写入。
export async function write(ctx, link, kind, sourceSide, source, target) {
  if (ctx.result.writes >= ctx.maxWrites) {
    ctx.result.deferred++;
    return;
  }
  const targetSide = sourceSide === "left" ? "right" : "left",
    opId = recordId(
      ctx.pairId,
      link.id,
      kind,
      sourceSide,
      source,
      target,
      ctx.writeAttempt || "automatic",
    );
  const existing = await ctx.repository.read(
    ctx.scope,
    COLLECTIONS.operations,
    opId,
  );
  if (existing) {
    ctx.result.blocked++;
    return;
  }
  const requestId = opId.slice(5),
    operation = {
      pairId: ctx.pairId,
      linkId: link.id,
      kind,
      sourceSide,
      targetSide,
      source,
      target,
      requestId,
      state: "inflight",
      createdAt: ctx.now(),
      ...(ctx.resolvingConflict
        ? { resolvingConflict: ctx.resolvingConflict }
        : {}),
    };
  await ctx.repository.transaction(ctx.scope, async (tx) => {
    const lease = await tx.get(COLLECTIONS.leases, ctx.pairId),
      pair = await tx.get(COLLECTIONS.pairs, ctx.pairId);
    if (
      lease?.data.token !== ctx.lease.token ||
      lease.data.until <= ctx.now() ||
      pair?.data.state !== "active"
    )
      throw new SyncError(
        "SYNC_OWNERSHIP_LOST",
        "同步已暂停或交接，本轮停止提交。",
      );
    if (await tx.get(COLLECTIONS.operations, opId))
      throw new SyncError("SYNC_BUSY", "这项修改正在核对。");
    const previous = await tx.get(COLLECTIONS.links, link.id);
    if (!previous)
      await tx.put(COLLECTIONS.links, link.id, link, { expectedRevision: 0 });
    await tx.put(COLLECTIONS.operations, opId, operation, {
      expectedRevision: 0,
    });
  });
  const adapter = ctx.sides[targetSide].adapter;
  // 子步骤先记意图再执行；中间失败不能把已经完成的母项误认为尚未提交。
  const progress=async value=>{
    if(!value||typeof value!=='object'||Object.keys(value).some(key=>!['step','state','targetId','recurrenceId'].includes(key))||typeof value.step!=='string'||!/^[-A-Za-z0-9_.:]{1,100}$/.test(value.step)||!['intent','completed'].includes(value.state)||value.targetId!==undefined&&(typeof value.targetId!=='string'||value.targetId.length>4096)||value.recurrenceId!==undefined&&!(typeof value.recurrenceId==='string'&&value.recurrenceId.length<=100||typeof value.recurrenceId==='number'&&Number.isSafeInteger(value.recurrenceId)))throw new SyncError('INVALID_WRITE_PROGRESS','系列操作状态无法核对。');
    await assertClaim(ctx.repository,ctx.scope,ctx.pairId,ctx.lease,ctx.now());
    await ctx.repository.transaction(ctx.scope,async tx=>{const held=await tx.get(COLLECTIONS.leases,ctx.pairId),pair=await tx.get(COLLECTIONS.pairs,ctx.pairId);if(held?.data.token!==ctx.lease.token||held.data.until<=ctx.now()||pair?.data.state!=='active')throw new SyncError('SYNC_OWNERSHIP_LOST','同步已暂停或交接，本轮停止提交。');const op=await tx.get(COLLECTIONS.operations,opId);if(!op||op.data.state!=='inflight'||(op.data.progress||[]).length>=1100)throw new SyncError('INVALID_WRITE_PROGRESS','系列操作已经需要核对。');const items=[...(op.data.progress||[]),{...value,at:ctx.now()}];await tx.put(COLLECTIONS.operations,opId,{...op.data,progress:items},{expectedRevision:op.revision});});
  };
  let response;
  try {
    await assertClaim(
      ctx.repository,
      ctx.scope,
      ctx.pairId,
      ctx.lease,
      ctx.now(),
    );
    if(adapter.nativeSync){
      if(kind==='create')response=await adapter.createEvent(source.value,{requestId,progress});
      else if(kind==='update')response=await adapter.updateEvent({eventId:target.id,event:source.value},{requestId,progress});
      else response=await adapter.deleteEvent({eventId:target.id},{requestId,progress});
    }else if (kind === "create")
      response = await adapter.createEvent(
        draft(source.value, ctx.pair[targetSide].timezone, { creating: true }),
        { requestId },
      );
    else if (kind === "update")
      response = await adapter.updateEvent({
        eventId: target.id,
        patch: patchDraft(
          source.value,
          target.value,
          ctx.pair[targetSide].timezone,
        ),
      });
    else response = await adapter.deleteEvent({ eventId: target.id });
  } catch (error) {
    response = {
      ok: false,
      reason:
        error instanceof SyncError && error.code === "SYNC_OWNERSHIP_LOST"
          ? "STALE_WRITE"
          : "UNKNOWN_WRITE",
    };
  }
  ctx.result.writes++;
  if (!response?.ok) {
    const currentOperation=await ctx.repository.read(ctx.scope,COLLECTIONS.operations,opId),startedSubsteps=(currentOperation?.data.progress||[]).length>0;
    const definite = !startedSubsteps && (
      [
        "READ_ONLY",
        "AUTH_REQUIRED",
        "VERSION_CONFLICT",
        "INVALID_ARGUMENT",
        "INVALID_EVENT",
        "NOT_FOUND",
        "STALE_WRITE",
        "SYNC_OWNERSHIP_LOST",
      ].includes(response?.reason) ||
      /^UNSUPPORTED_[A-Z_]+$/.test(response?.reason || ""));
    await save(
      ctx.repository,
      ctx.scope,
      COLLECTIONS.operations,
      opId,
      (old) => ({
        ...old,
        state: definite ? "rejected" : "uncertain",
        reason: definite ? response.reason : "UNKNOWN_WRITE",
      }),
    );
    if (definite)
      await conflict(
        ctx,
        "write_rejected",
        link,
        sourceSide === "left" ? source : target,
        sourceSide === "left" ? target : source,
      );
    else ctx.result.uncertain++;
    return;
  }
  let actual;
  if (kind !== "delete") {
    try {
      if (kind === "update" && response.data?.id !== target.id)
        throw new Error("编号不符");
      actual = {
        id: response.data.id,
        value: canonical(response.data, ctx.pair[targetSide].timezone,{extended:ctx.pair.nativeSeriesVersion===1}),
      };
      actual.fingerprint = hash(actual.value);
    } catch {
      await save(
        ctx.repository,
        ctx.scope,
        COLLECTIONS.operations,
        opId,
        (old) => ({
          ...old,
          state: "uncertain",
          reason: "INVALID_WRITE_RESPONSE",
        }),
      );
      ctx.result.uncertain++;
      return;
    }
  }
  await finishOperation(ctx, opId, operation, link, actual);
}
// 来源映射与成功回执一起提交，重启后不会把新副本再次当作来源复制。
export async function finishOperation(ctx, opId, operation, link, actual) {
  const { kind, sourceSide, targetSide, source } = operation,
    resolution = ctx.resolvingConflict || operation.resolvingConflict,
    next = { ...link, state: kind === "delete" ? "deleted" : "linked" };
  if (kind !== "delete") {
    next[sourceSide + "Id"] = source.id;
    next[targetSide + "Id"] = actual.id;
    next[sourceSide + "Fingerprint"] = source.fingerprint;
    next[targetSide + "Fingerprint"] = actual.fingerprint;
  }
  await ctx.repository.transaction(ctx.scope, async (tx) => {
    const old = await tx.get(COLLECTIONS.links, link.id),
      op = await tx.get(COLLECTIONS.operations, opId);
    if (!op || op.data.state === "completed") return;
    await tx.put(COLLECTIONS.links, link.id, next, {
      expectedRevision: old?.revision || 0,
    });
    await tx.put(
      COLLECTIONS.operations,
      opId,
      {
        ...op.data,
        state: "completed",
        completedAt: ctx.now(),
        ...(actual ? { actual } : {}),
      },
      { expectedRevision: op.revision },
    );
    if (resolution) {
      const resolved = await tx.get(COLLECTIONS.conflicts, resolution.id);
      if (resolved?.data.state === "open")
        await tx.put(
          COLLECTIONS.conflicts,
          resolved.id,
          {
            ...resolved.data,
            state: "resolved",
            choice: resolution.choice,
            resolvedAt: ctx.now(),
          },
          { expectedRevision: resolved.revision },
        );
    }
  });
  if (kind !== "delete" && actual.fingerprint !== source.fingerprint)
    await conflict(
      ctx,
      "provider_normalized",
      next,
      sourceSide === "left" ? source : actual,
      sourceSide === "left" ? actual : source,
    );
}
// 已配对记录优先处理，双边修改与删除后修改都会进入人工选择。
async function processLink(ctx, link) {
  if (link.state !== "linked") return;
  const left = await currentEntry(ctx, "left", link.leftId),
    right = await currentEntry(ctx, "right", link.rightId);
  if (left.error || right.error) {
    ctx.result.blocked++;
    ctx.result.issues.push({
      linkId: link.id,
      code: left.error || right.error,
    });
    return;
  }
  if (left.absent && right.absent) {
    await save(
      ctx.repository,
      ctx.scope,
      COLLECTIONS.links,
      link.id,
      (old) => ({ ...old, state: "deleted" }),
    );
    return;
  }
  if (left.absent || right.absent) {
    const sourceSide = left.absent ? "left" : "right",
      target = left.absent ? right : left,
      other = sourceSide === "left" ? "right" : "left";
    if (target.fingerprint !== link[other + "Fingerprint"])
      await conflict(ctx, "delete_modified", link, left, right);
    else
      await write(
        ctx,
        link,
        "delete",
        sourceSide,
        left.absent ? left : right,
        target,
      );
    return;
  }
  const lc = left.fingerprint !== link.leftFingerprint,
    rc = right.fingerprint !== link.rightFingerprint;
  if (left.fingerprint === right.fingerprint) {
    if (lc || rc)
      await save(
        ctx.repository,
        ctx.scope,
        COLLECTIONS.links,
        link.id,
        (old) => ({
          ...old,
          leftFingerprint: left.fingerprint,
          rightFingerprint: right.fingerprint,
        }),
      );
    return;
  }
  if (lc && rc) {
    await conflict(ctx, "concurrent_edit", link, left, right);
    return;
  }
  if (!lc && !rc) {
    await conflict(ctx, "provider_normalized", link, left, right);
    return;
  }
  if (lc || rc)
    await write(
      ctx,
      link,
      "update",
      lc ? "left" : "right",
      lc ? left : right,
      lc ? right : left,
    );
}
// 未配对的相同旧事项只登记冲突，系统不猜它们属于同一日程。
async function processNew(ctx, links) {
  const tracked = { left: new Set(), right: new Set() };
  for (const link of links)
    for (const side of ["left", "right"])
      if (link[side + "Id"]) tracked[side].add(link[side + "Id"]);
  const fresh = Object.fromEntries(
    ["left", "right"].map((side) => [
      side,
      ctx.sides[side].events.filter((event) => !tracked[side].has(event.id)),
    ]),
  );
  for (const side of ["left", "right"])
    for (const event of fresh[side])
      if (event.error)
        ctx.result.issues.push({ side, eventId: event.id, code: event.error });
  for (const [left, right] of duplicateCandidates(fresh.left, fresh.right)) {
    const link = {
      id: recordId(ctx.pairId, "existing", left.id, right.id),
      pairId: ctx.pairId,
      leftId: left.id,
      rightId: right.id,
    };
    await conflict(ctx, "possible_duplicate", link, left, right);
    tracked.left.add(left.id);
    tracked.right.add(right.id);
  }
  for (const side of ["left", "right"])
    for (const event of fresh[side]) {
      if (event.error || tracked[side].has(event.id)) continue;
      const link = {
        id: recordId(ctx.pairId, side, event.id),
        pairId: ctx.pairId,
        state: "pending",
        [side + "Id"]: event.id,
      };
      await write(ctx, link, "create", side, event, {
        absent: true,
        definitive: true,
      });
      if (ctx.result.uncertain) return;
    }
}
// 待核对操作阻止后续写入，避免中断后产生副本或覆盖未知结果。
export async function runMirror(ctx) {
  const operations = (
    await all(ctx.repository, ctx.scope, COLLECTIONS.operations)
  ).filter(
    (row) =>
      row.data.pairId === ctx.pairId &&
      ["inflight", "uncertain"].includes(row.data.state),
  );
  if (operations.length) {
    ctx.result.uncertain = operations.length;
    return ctx.result;
  }
  const links = (await all(ctx.repository, ctx.scope, COLLECTIONS.links))
    .filter((row) => row.data.pairId === ctx.pairId)
    .map((row) => ({ id: row.id, ...row.data }));
  for (const link of links) {
    await processLink(ctx, link);
    if (ctx.result.uncertain) return ctx.result;
  }
  await processNew(ctx, links);
  return ctx.result;
}
