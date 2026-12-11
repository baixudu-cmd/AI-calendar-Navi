// 活动队列与历史回执分开，正常领取不扫描越来越长的聊天历史。
const COLLECTION = 'core_queue', ID = 'pending', MAX_PENDING = 2000;

// 已建立的活动索引可以直接读取，只有旧用户尚未建索引时才在事务中重建。
export async function readQueue(repository, scope) {
  return await repository.read(scope, COLLECTION, ID) ?? repository.transaction(scope, loadQueue);
}

// 首次升级只重建一次活动索引，无法读完整时明确失败，不跳过旧交代。
export async function loadQueue(tx) {
  const existing = await tx.get(COLLECTION, ID);
  if (existing) return existing;
  const turns = []; let cursor = 0;
  for (let page = 0; page < 50; page++) {
    const rows = await tx.list('operations', { afterSequence: cursor, limit: 200 });
    for (const row of rows.filter(row => row.data.status === 'queued' && row.data.input)) turns.push({ key: row.id, acceptedSequence: row.data.acceptedSequence });
    if (rows.length < 200) { turns.sort((a, b) => a.acceptedSequence - b.acceptedSequence); return tx.put(COLLECTION, ID, { turns }); }
    cursor = rows.at(-1).sequence;
  }
  throw Error('活动队列需要先完成索引核对，未跳过旧消息');
}

// 接收和入队与用户原话处于同一事务，队列满时不会只保存半条交代。
export async function enqueueTurn(tx, key, acceptedSequence) {
  const queue = await loadQueue(tx);
  if (queue.data.turns.some(turn => turn.key === key)) return;
  if (queue.data.turns.length >= MAX_PENDING) throw Error('待处理消息较多，请稍后再交代');
  const turns = [...queue.data.turns, { key, acceptedSequence }].sort((a, b) => a.acceptedSequence - b.acceptedSequence);
  await tx.put(COLLECTION, ID, { turns }, { expectedRevision: queue.revision });
}

// 领取只移除队首，其他实例不能越过先收到的消息。
export async function shiftTurn(tx, queue, key) {
  if (queue.data.turns[0]?.key !== key) throw Error('处理顺序已变化，未跳过原交代');
  await tx.put(COLLECTION, ID, { turns: queue.data.turns.slice(1) }, { expectedRevision: queue.revision });
}
