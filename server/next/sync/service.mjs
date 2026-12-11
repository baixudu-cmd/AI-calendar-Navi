// 双向日历镜像入口复用连接器目录与个人仓库；宿主负责身份认证、定时运行和对外接口。
import { createConflictResolver } from "./resolution.mjs";
import { randomUUID } from "node:crypto";
import {
  COLLECTIONS,
  SyncError,
  scopeValue,
  pairInput,
  pairCalendars,
  identifier,
  inventoryDigest,
  windowRange,
} from "./contracts.mjs";
import { all, save, claim, release, assertClaim, renewClaim } from "./store.mjs";
import {
  readSides,
  previewSummary,
  currentEntry,
  entry,
} from "./snapshots.mjs";
import { runMirror, finishOperation } from "./engine.mjs";
import { createProjector } from "./projection.mjs";
// 所有设置由宿主注入，服务不读取凭据、生产配置或服务器本地时区。
export function createCalendarSyncService({
  repository,
  calendarDirectory,
  clock = Date.now,
  previewTtlMs = 600000,
  leaseMs = 60000,
  maxWrites = 50,
  confirmAbsent,
  recoverWrite,
} = {}) {
  if (
    !repository?.transaction ||
    !calendarDirectory?.bindAdapter ||
    !Number.isSafeInteger(previewTtlMs) ||
    previewTtlMs < 1000 ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 1000 ||
    !Number.isSafeInteger(maxWrites) ||
    maxWrites < 1 ||
    maxWrites > 200
  )
    throw new SyncError(
      "INVALID_CONFIG",
      "同步服务需要个人仓库、日历目录和有效执行限制。",
    );
  const now = () => {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0)
      throw new SyncError("INVALID_CLOCK", "同步时钟无效。");
    return value;
  };
  // 公开方法每次都核对个人范围，记录只能从当前人的仓库读取。
  async function pairRow(scope, pairId) {
    scope = scopeValue(scope);
    identifier(pairId);
    const row = await repository.read(scope, COLLECTIONS.pairs, pairId);
    if (!row) throw new SyncError("NOT_FOUND", "没有找到这组日历同步。");
    return row;
  }
  // 已暂停的配对仍占用日历，防止另一个配对继续形成复制环。
  async function available(tx, input, except) {
    const rows = await tx.list(COLLECTIONS.pairs, { limit: 200 });
    if (rows.length === 200)
      throw new SyncError("SYNC_LIMIT", "日历配对过多，请先整理。");
    for (const row of rows)
      if (
        row.id !== except &&
        [row.data.left.calendarId, row.data.right.calendarId].some((id) =>
          [input.leftCalendarId, input.rightCalendarId].includes(id),
        )
      )
        throw new SyncError(
          "CALENDAR_ALREADY_PAIRED",
          "其中一个日历已有同步配对，请先继续或整理原配对。",
        );
  }
  // 预览不写入日历，确认版本绑定本次完整读取的内容。
  async function preview(scope, input) {
    scope = scopeValue(scope);
    input = pairInput(input);
    const calendars = await calendarDirectory.listCalendars(scope),
      parts = pairCalendars(calendars, input),
      pair = {
        ...parts,
        range: input.window ? windowRange(input.window, now()) : input.range,
        ...(input.window ? { window: input.window } : {}),
        ...(input.name ? { name: input.name } : {}),
        state: "preview",
        ...(typeof calendarDirectory.bindSyncAdapter==='function'?{nativeSeriesVersion:1}:{}),
        createdAt: now(),
        previewVersion: randomUUID(),
        expiresAt: now() + previewTtlMs,
      };
    const sides = await readSides(calendarDirectory, scope, pair);
    pair.digest = inventoryDigest(sides);
    pair.summary = previewSummary(sides);
    const id = "sync_" + randomUUID();
    await repository.transaction(scope, async (tx) => {
      await available(tx, input);
      await tx.put(COLLECTIONS.pairs, id, pair, { expectedRevision: 0 });
    });
    return { pairId: id, ...pair };
  }
  // 已有预览过期或来源变化时刷新同一配对，不创建第二条复制路径。
  async function refreshPreview(scope, pairId) {
    scope = scopeValue(scope);
    const row = await pairRow(scope, pairId);
    if (row.data.state !== "preview")
      throw new SyncError(
        "ALREADY_CONFIRMED",
        "已经启用的同步请使用暂停和恢复。",
      );
    const parts = pairCalendars(await calendarDirectory.listCalendars(scope), {
      leftCalendarId: row.data.left.calendarId,
      rightCalendarId: row.data.right.calendarId,
    });
    const range = row.data.window ? windowRange(row.data.window, now()) : row.data.range;
    const sides = await readSides(calendarDirectory, scope, {
        ...row.data,
        ...parts,
        range,
      }),
      next = {
        ...row.data,
        ...parts,
        range,
        previewVersion: randomUUID(),
        expiresAt: now() + previewTtlMs,
        digest: inventoryDigest(sides),
        summary: previewSummary(sides),
      };
    await repository.transaction(scope, async (tx) => {
      await tx.put(COLLECTIONS.pairs, pairId, next, {
        expectedRevision: row.revision,
      });
    });
    return { pairId, ...next };
  }
  // 启用必须包含用户看过的预览版本；日历变化后需要重新预览。
  async function confirm(scope, pairId, { previewVersion, confirmed } = {}) {
    scope = scopeValue(scope);
    const row = await pairRow(scope, pairId),
      pair = row.data;
    if (
      confirmed !== true ||
      typeof previewVersion !== "string" ||
      previewVersion !== pair.previewVersion ||
      pair.state !== "preview" ||
      pair.expiresAt <= now()
    )
      throw new SyncError(
        "CONFIRMATION_REQUIRED",
        "请重新查看同步预览，再确认启用。",
      );
    const parts = pairCalendars(await calendarDirectory.listCalendars(scope), {
      leftCalendarId: pair.left.calendarId,
      rightCalendarId: pair.right.calendarId,
    });
    if (
      ["left", "right"].some(
        (side) => parts[side].timezone !== pair[side].timezone,
      )
    )
      throw new SyncError("PREVIEW_CHANGED", "日历时区发生变化，请重新预览。");
    const sides = await readSides(calendarDirectory, scope, pair);
    if (inventoryDigest(sides) !== pair.digest)
      throw new SyncError(
        "PREVIEW_CHANGED",
        "日历内容发生了变化，请重新预览再启用。",
      );
    return repository.transaction(scope, async (tx) => {
      const current = await tx.get(COLLECTIONS.pairs, pairId);
      if (current.revision !== row.revision || current.data.expiresAt <= now())
        throw new SyncError("PREVIEW_CHANGED", "同步预览已变化，请重新查看。");
      const next = { ...pair, state: "active", confirmedAt: now() };
      await tx.put(COLLECTIONS.pairs, pairId, next, {
        expectedRevision: row.revision,
      });
      return { pairId, ...next };
    });
  }
  // 确认后的滚动配对按本人时区计算当轮范围，窗口外旧映射仍按来源编号跟踪。
  async function context(scope, pairId, lease, pair) {
    pair = { ...pair, range: pair.window && pair.state !== "preview" ? windowRange(pair.window, now()) : pair.range };
    const current = pairCalendars(
      await calendarDirectory.listCalendars(scope),
      {
        leftCalendarId: pair.left.calendarId,
        rightCalendarId: pair.right.calendarId,
      },
    );
    if (
      ["left", "right"].some(
        (side) => current[side].timezone !== pair[side].timezone,
      )
    )
      throw new SyncError(
        "CALENDAR_CHANGED",
        "日历时区发生变化，请暂停同步并核对配对设置。",
      );
    const result = {
      writes: 0,
      conflicts: 0,
      uncertain: 0,
      blocked: 0,
      deferred: 0,
      issues: [],
    };
    const beforeWrite = async () => {
      if(pair.nativeSeriesVersion===1)await renewClaim(repository,scope,pairId,lease,now(),leaseMs);
      else await assertClaim(repository, scope, pairId, lease, now());
      return true;
    };
    return {
      repository,
      scope,
      pairId,
      pair,
      lease,
      now,
      maxWrites,
      confirmAbsent,
      result,
      sides: await readSides(
        calendarDirectory,
        scope,
        pair,
        lease ? beforeWrite : undefined,
      ),
    };
  }
  // 持久锁防止多进程同时执行，未知写入会在下一轮阻止继续提交。
  async function tick(scope, pairId) {
    scope = scopeValue(scope);
    const row = await pairRow(scope, pairId);
    if (row.data.state !== "active")
      throw new SyncError("NOT_ACTIVE", "这组日历同步尚未启用或已经暂停。");
    const lease = await claim(repository, scope, pairId, now(), leaseMs);
    try {
      const ctx = await context(scope, pairId, lease, row.data);
      const result = await runMirror(ctx);
      // 旧进程不能在交接或暂停之后回写“最近同步完成”，避免覆盖新一轮状态。
      await repository.transaction(scope, async tx => {
        const current = await tx.get(COLLECTIONS.pairs, pairId), held = await tx.get(COLLECTIONS.leases, pairId);
        if(current?.data.state !== "active" || held?.data.token !== lease.token || held.data.until <= now()) { result.ownershipLost = true; return; }
        await tx.put(COLLECTIONS.pairs, pairId, { ...current.data, lastRunAt: now(), lastResult: result, lastRange: ctx.pair.range, lastSummary: previewSummary(ctx.sides) }, { expectedRevision: current.revision });
      });
      return result;
    } finally {
      await release(repository, scope, pairId, lease);
    }
  }
  // 暂停只阻止新的外部提交，已经发送到日历的请求仍需核对回执。
  async function pause(scope, pairId) {
    scope = scopeValue(scope);
    await pairRow(scope, pairId);
    const row = await save(
      repository,
      scope,
      COLLECTIONS.pairs,
      pairId,
      (pair) => ({ ...pair, state: "paused", pausedAt: now() }),
    );
    return { pairId, ...row.data };
  }
  // 恢复沿用已有映射；首次启用仍必须通过预览确认。
  async function resume(scope, pairId) {
    scope = scopeValue(scope);
    const row = await pairRow(scope, pairId);
    if (
      row.data.state !== "paused" ||
      !Number.isSafeInteger(row.data.confirmedAt)
    )
      throw new SyncError("CONFIRMATION_REQUIRED", "请先确认日历同步预览。");
    const next = await save(
      repository,
      scope,
      COLLECTIONS.pairs,
      pairId,
      (pair) => ({ ...pair, state: "active" }),
    );
    return { pairId, ...next.data };
  }
  // 状态用于展示待核对事项，不返回任何账户凭据。
  async function status(scope, pairId) {
    scope = scopeValue(scope);
    const row = await pairRow(scope, pairId),
      result = { pair: { pairId, ...row.data } };
    for (const key of ["links", "conflicts", "operations"])
      result[key] = (await all(repository, scope, COLLECTIONS[key]))
        .filter((item) => item.data.pairId === pairId)
        .map((item) => ({
          id: item.id,
          revision: item.revision,
          ...item.data,
        }));
    return result;
  }
  // 配对列表只属于当前个人，宿主据此安排后续定时任务。
  async function list(scope) {
    scope = scopeValue(scope);
    return (await all(repository, scope, COLLECTIONS.pairs)).map((row) => ({
      pairId: row.id,
      ...row.data,
    }));
  }
  const resolveConflict = createConflictResolver({
    repository,
    pairRow,
    context,
    now,
    leaseMs,
  });
  // 未知创建只能用供应商请求编号证明；系统绝不按标题或时间猜测写入成功。
  async function reconcile(scope, pairId, operationId) {
    scope = scopeValue(scope);
    identifier(operationId);
    const pair = await pairRow(scope, pairId),
      row = await repository.read(scope, COLLECTIONS.operations, operationId);
    if (
      !row ||
      row.data.pairId !== pairId ||
      !["inflight", "uncertain"].includes(row.data.state)
    )
      throw new SyncError("NOT_PENDING", "这项操作无需核对。");
    const lease = await claim(repository, scope, pairId, now(), leaseMs);
    try {
      const ctx = await context(scope, pairId, null, pair.data),
        op = row.data,
        link = await repository.read(scope, COLLECTIONS.links, op.linkId);
      if (!link) throw new SyncError("NOT_FOUND", "同步来源映射缺失。");
      let actual;
      if (op.kind === "create") {
        if (!recoverWrite)
          return { resolved: false, reason: "REQUEST_PROOF_REQUIRED" };
        const proof = await recoverWrite({
          scope,
          pairId,
          operationId,
          requestId: op.requestId,
          calendarId: pair.data[op.targetSide].calendarId,
          adapter: ctx.sides[op.targetSide].adapter,
        });
        if (proof?.matchedRequestId !== op.requestId || !proof.event)
          return { resolved: false, reason: "REQUEST_PROOF_REQUIRED" };
        actual = entry(proof.event, pair.data[op.targetSide].timezone,{extended:pair.data.nativeSeriesVersion===1});
      } else actual = await currentEntry(ctx, op.targetSide, op.target.id);
      if (actual.error) return { resolved: false, reason: actual.error };
      if (
        op.kind === "delete"
          ? !actual.absent
          : actual.fingerprint !== op.source.fingerprint
      )
        return { resolved: false, reason: "WRITE_RESULT_UNVERIFIED" };
      await finishOperation(
        ctx,
        operationId,
        op,
        { ...link.data, id: link.id },
        op.kind === "delete" ? undefined : actual,
      );
      return { resolved: true };
    } finally {
      await release(repository, scope, pairId, lease);
    }
  }
  return {
    preview,
    refreshPreview,
    confirm,
    tick,
    pause,
    resume,
    status,
    list,
    resolveConflict,
    reconcile,
    projectEvents: createProjector({ repository, calendarDirectory }),
  };
}
