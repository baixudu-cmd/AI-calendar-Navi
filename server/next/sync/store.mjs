// 同步状态复用个人仓库事务，跨进程领取在外部日历调用前完成。
import {assertPersonalOpenInTransaction} from '../product/personal-contracts.mjs';
import { randomUUID } from "node:crypto";
import { COLLECTIONS, SyncError, hash } from "./contracts.mjs";
// 所有分页必须读完，达到上限时停止，不把部分记录当作不存在。
export async function all(repository, scope, collection) {
  const rows = [];
  let cursor = 0;
  for (let page = 0; page < 50; page++) {
    const next = await repository.list(scope, collection, {
      afterSequence: cursor,
      limit: 200,
    });
    rows.push(...next);
    if (next.length < 200) return rows;
    cursor = next.at(-1).sequence;
  }
  throw new SyncError("SYNC_LIMIT", "同步记录过多，需要先整理范围。");
}
// 已有版本只按读取版本替换，调用方不能静默覆盖新状态。
export async function save(repository, scope, collection, id, callback) {
  return repository.transaction(scope, async (tx) => {
    const row = await tx.get(collection, id),
      data = await callback(row?.data, row);
    return tx.put(collection, id, data, {
      expectedRevision: row?.revision || 0,
    });
  });
}
// 来源编号只参与内部哈希，不把账户或日历正文放入操作编号。
export function recordId(...parts) {
  return "sync_" + hash(parts);
}
// 领取锁与独立操作意图共同阻止进程崩溃后的重复提交。
export async function claim(repository, scope, pairId, now, leaseMs) {
  return repository.transaction(scope, async (tx) => {
    await assertPersonalOpenInTransaction(tx);
    const row = await tx.get(COLLECTIONS.leases, pairId);
    if (row?.data.until > now)
      throw new SyncError("SYNC_BUSY", "这组日历正在同步。");
    const lease = { token: randomUUID(), until: now + leaseMs };
    await tx.put(COLLECTIONS.leases, pairId, lease, {
      expectedRevision: row?.revision || 0,
    });
    return lease;
  });
}
// 每次供应商写入前核对最新代际；暂停后不能继续使用旧领取资格。
export async function assertClaim(repository, scope, pairId, lease, now) {
  await repository.transaction(scope,assertPersonalOpenInTransaction);
  const pair = await repository.read(scope, COLLECTIONS.pairs, pairId),
    current = await repository.read(scope, COLLECTIONS.leases, pairId);
  if (
    pair?.data.state !== "active" ||
    current?.data.token !== lease.token ||
    current.data.until <= now
  )
    throw new SyncError(
      "SYNC_OWNERSHIP_LOST",
      "同步资格已变化，本次停止追加写入。",
    );
  return pair;
}
// 原生系列可能包含多个写入步骤，只延长仍有效且属于本轮的领取，绝不复活过期锁。
export async function renewClaim(repository,scope,pairId,lease,now,leaseMs){
  return repository.transaction(scope,async tx=>{
    const pair=await tx.get(COLLECTIONS.pairs,pairId),current=await tx.get(COLLECTIONS.leases,pairId);
    if(pair?.data.state!=='active'||current?.data.token!==lease.token||current.data.until<=now)throw new SyncError('SYNC_OWNERSHIP_LOST','同步资格已变化，本轮停止追加写入。');
    if(current.data.until-now<leaseMs/2)await tx.put(COLLECTIONS.leases,pairId,{...current.data,until:now+leaseMs},{expectedRevision:current.revision});
    return true;
  });
}
// 只释放自己的领取，旧进程不能清掉新进程已经取得的锁。
export async function release(repository, scope, pairId, lease) {
  await save(repository, scope, COLLECTIONS.leases, pairId, (old) =>
    old?.token === lease.token
      ? { ...old, until: 0 }
      : old || { token: "none", until: 0 },
  );
}
