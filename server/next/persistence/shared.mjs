// 仓库共用校验与事务快照；业务集合由宿主选择，用户正文不能提供可信范围。
export class RepositoryError extends Error {
  constructor(code, message) { super(message); this.name = 'RepositoryError'; this.code = code; }
}
// 版本冲突保留当前版本，调用方必须重新读取，不能自动覆盖。
export class RevisionConflictError extends RepositoryError {
  constructor(expectedRevision, actualRevision) { super('REVISION_CONFLICT', '对象版本已变化，请重新读取。'); this.expectedRevision = expectedRevision; this.actualRevision = actualRevision; }
}
// 可信身份必须已经由身份服务核对，仓库继续拒绝空值与特殊键。
export function normalizeScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new RepositoryError('INVALID_SCOPE', '需要可信的组织与个人范围。');
  const clean = {};
  for (const key of ['tenantId', 'userId']) {
    const value = scope[key];
    if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) throw new RepositoryError('INVALID_SCOPE', '组织与个人编号无效。');
    clean[key] = value;
  }
  return clean;
}
// JSON编码的二元组避免字符串拼接造成范围碰撞。
export function scopeKey(scope) { const s = normalizeScope(scope); return JSON.stringify([s.tenantId, s.userId]); }
// 集合名与对象编号不允许目录跳转、特殊原型键及控制字符。
export function assertName(value, kind = 'id') {
  const pattern = kind === 'collection' ? /^[A-Za-z][A-Za-z0-9_-]{0,99}$/ : /^[\p{L}\p{N}_.:@+-][\p{L}\p{N}_.:@+ -]{0,299}$/u;
  if (typeof value !== 'string' || !pattern.test(value) || ['.', '..', '__proto__', 'prototype', 'constructor'].includes(value) || value.trim() !== value) throw new RepositoryError('INVALID_NAME', '集合或对象编号无效。');
  return value;
}
// 所有实现都只接受JSON业务值，避免内存实现与重启后的数据含义不同。
export function cloneData(value) {
  const seen = new Set();
  function check(item, depth) {
    if (depth > 100) throw new RepositoryError('INVALID_DATA', '业务数据层级过深。');
    if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || seen.has(item) || !Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new RepositoryError('INVALID_DATA', '仓库只保存JSON业务数据。');
    seen.add(item);
    for (const key of Object.keys(item)) check(item[key], depth + 1);
    if (Array.isArray(item) && Object.keys(item).length !== item.length) throw new RepositoryError('INVALID_DATA', '业务数组不能有空缺或附加字段。');
    seen.delete(item);
  }
  check(value, 0); return JSON.parse(JSON.stringify(value));
}
// 增量游标与容量始终有界，不把无效参数解释为全量查询。
export function listOptions({ afterSequence = 0, limit = 200 } = {}) {
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new RepositoryError('INVALID_CURSOR', '增量游标或数量无效。');
  return { afterSequence, limit: Math.min(limit, 200) };
}
// 新对象以0作为预期版本，已有对象必须显式使用刚读取的版本。
export function expectedRevision(options = {}) {
  const revision = options.expectedRevision ?? 0;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new RepositoryError('INVALID_REVISION', '预期版本无效。');
  return revision;
}
// 容量溢出必须显式失败，不能产生不精确的序号。
export function nextNumber(number) {
  if (!Number.isSafeInteger(number) || number < 0 || number >= Number.MAX_SAFE_INTEGER) throw new RepositoryError('COUNTER_OVERFLOW', '仓库序号超出可用范围。');
  return number + 1;
}
// 每个范围独立串行，不同个人不会互相等待。
export function createScopeQueue() {
  const queues = new Map();
  return (key, callback) => {
    const previous = queues.get(key) || Promise.resolve();
    const result = previous.catch(() => {}).then(callback), tail = result.catch(() => {});
    queues.set(key, tail);
    tail.finally(() => { if (queues.get(key) === tail) queues.delete(key); });
    return result;
  };
}
// 快照以数组保存集合与编号，避免对象键带来的原型继承问题。
export function emptySnapshot() { return { version: 1, sequence: 0, records: [] }; }
// 恢复文件必须整体通过校验，损坏不能被当作空仓库覆盖。
export function validateSnapshot(value) {
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.sequence) || value.sequence < 0 || !Array.isArray(value.records)) throw new RepositoryError('CORRUPT_SNAPSHOT', '仓库快照无效。');
  const keys = new Set(), sequences = new Set();
  for (const row of value.records) {
    assertName(row.collection, 'collection'); assertName(row.id);
    const key = JSON.stringify([row.collection, row.id]);
    if (keys.has(key) || !Number.isSafeInteger(row.revision) || row.revision < 1 || !Number.isSafeInteger(row.sequence) || row.sequence < 1 || row.sequence > value.sequence || sequences.has(row.sequence)) throw new RepositoryError('CORRUPT_SNAPSHOT', '仓库记录版本或序号无效。');
    keys.add(key); sequences.add(row.sequence); cloneData(row.data);
  }
  return cloneData(value);
}
// 内存和文件仓库共用暂存事务；回调失败时整个快照都不会发布。
export function snapshotTransaction(original) {
  const draft = cloneData(original); let open = true, dirty = false;
  const assertOpen = () => { if (!open) throw new RepositoryError('TRANSACTION_CLOSED', '事务已经结束。'); };
  const getRow = (collection, id) => { assertOpen(); assertName(collection, 'collection'); assertName(id); return draft.records.find(row => row.collection === collection && row.id === id); };
  const publicRow = row => row ? cloneData({ id: row.id, revision: row.revision, sequence: row.sequence, data: row.data }) : undefined;
  const tx = {
    async get(collection, id) { return publicRow(getRow(collection, id)); },
    async list(collection, options) { assertOpen(); assertName(collection, 'collection'); const { afterSequence, limit } = listOptions(options); return draft.records.filter(row => row.collection === collection && row.sequence > afterSequence).sort((a,b) => a.sequence-b.sequence).slice(0,limit).map(publicRow); },
    async put(collection, id, data, options) {
      const old = getRow(collection, id), expected = expectedRevision(options), actual = old?.revision || 0;
      if (expected !== actual) throw new RevisionConflictError(expected, actual);
      const row = { collection, id, revision: nextNumber(actual), sequence: nextNumber(draft.sequence), data: cloneData(data) };
      draft.sequence = row.sequence; const index = draft.records.indexOf(old); if (index < 0) draft.records.push(row); else draft.records[index] = row;
      dirty = true; return publicRow(row);
    },
  };
  return { tx, close() { open = false; }, get dirty() { return dirty; }, snapshot: () => cloneData(draft) };
}
