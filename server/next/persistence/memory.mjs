// 内存仓库用于合成验证和候选宿主；事务只在成功收尾后发布完整快照。
import { normalizeScope, scopeKey, createScopeQueue, emptySnapshot, snapshotTransaction } from './shared.mjs';
export { RepositoryError, RevisionConflictError } from './shared.mjs';
// 不共享全局实例，调用方可以独立创建测试工作区。
export function createMemoryRepository() {
  const snapshots = new Map(), serial = createScopeQueue();
  const repository = {
    async read(scope, collection, id) { const state = snapshotTransaction(snapshots.get(scopeKey(scope)) || emptySnapshot()); try { return await state.tx.get(collection, id); } finally { state.close(); } },
    async list(scope, collection, options) { const state = snapshotTransaction(snapshots.get(scopeKey(scope)) || emptySnapshot()); try { return await state.tx.list(collection, options); } finally { state.close(); } },
    async transaction(scope, callback) {
      normalizeScope(scope); const key = scopeKey(scope);
      return serial(key, async () => {
        const state = snapshotTransaction(snapshots.get(key) || emptySnapshot());
        try { const result = await callback(state.tx); if (state.dirty) snapshots.set(key, state.snapshot()); return result; } finally { state.close(); }
      });
    },
  };
  return repository;
}
