// 将既有待办、提醒和经验算法接到个人仓库，模型不能指定其他人的存储范围。
import { getTodoReminder, reconcileTodoReminders } from './todo-reminders.mjs';

const clean = value => JSON.parse(JSON.stringify(value));

// 在短事务内重新读取最新快照，调用原纯内存算法并保存结果。
function wrappedStore({ repository, scope, id, create, snapshot, readonly, mutating, measure, guardTransaction = async () => {} }) {
  const output = {};
  for (const method of readonly) output[method] = (...args) => measure(id + '.read', async () => {
    const record = await repository.read(scope, 'core_user', id);
    return create(record?.data)[method](...args);
  });
  for (const method of mutating) output[method] = (...args) => measure(id + '.write', () => repository.transaction(scope, async tx => {
    await guardTransaction(tx);
    const record = await tx.get('core_user', id), store = create(record?.data);
    const result = await store[method](...args);
    await tx.put('core_user', id, clean(await snapshot(store)), { expectedRevision: record?.revision || 0 });
    return result;
  }));
  return output;
}

// 同一个事务同步待办与提醒；调用方可以先在这个事务验证送达回执。
export async function mutateSeedStoreInTransaction({ tx, modules, method, args, now, timezone, todoRemindersEnabled }) {
  const record = await tx.get('core_user', 'todos');
  const store = modules.seed.createMemorySeedLiteStore(record?.data || []);
  const before = await store.list();
  const result = await store[method](...args);
  const after = await store.list();
  const explicitlySet = new Set();
  if (method === 'add' && args[0].reminderAt) explicitlySet.add(result.seedId);
  if (method === 'update' && args[1].reminderAt && !args[1].clearReminder) args[0].forEach(id => explicitlySet.add(id));
  await reconcileTodoReminders({ tx, before, after, explicitlySet, now, timezone, enabled: todoRemindersEnabled });
  await tx.put('core_user', 'todos', clean(after), { expectedRevision: record?.revision || 0 });
  return result;
}

// 待办与提醒属于个人，同一人的不同会话共享真实收件箱和提醒任务。
export function createCoreStores({ modules, repository, scope, guardTransaction = async () => {}, clock = Date.now, timezone, todoRemindersEnabled = false, measure = (_phase, action) => action() }) {
  const seedStore = {
    list: () => measure('todos.read', async () => {
      const record = await repository.read(scope, 'core_user', 'todos');
      return modules.seed.createMemorySeedLiteStore(record?.data || []).list();
    }),
    ...(todoRemindersEnabled && {
      getTodoReminder: seedId => measure('todos.read', () => repository.transaction(scope, tx => getTodoReminder(tx, seedId), { readOnly: true })),
    }),
  };
  for (const method of ['add', 'complete', 'update', 'updateLatest']) {
    seedStore[method] = (...args) => measure('todos.write', () => repository.transaction(scope, async tx => {
      await guardTransaction(tx);
      return mutateSeedStoreInTransaction({ tx, modules, method, args, now: clock(), timezone, todoRemindersEnabled });
    }));
  }
  const reminderStore = wrappedStore({ repository, scope, guardTransaction, measure, id: 'reminders',
    create: data => modules.reminders.createMemoryWechatReminderStore(data?.jobs || [], data?.series || [], data?.eventSettings),
    snapshot: async store => {
      const document = await store.snapshot?.();
      return { jobs: document?.jobs || await store.list(), series: document?.recurringSeries || await store.listRecurringSeries(), eventSettings: document?.eventSettings };
    },
    readonly: ['list', 'listRecurringSeries', 'snapshot'],
    mutating: ['addMany', 'cancelForEvents', 'markSent', 'markFailed', 'upsertRecurringSeries', 'upsertRecurringInstanceReminder', 'materializeRecurringSeries', 'replaceEventReminders'],
  });
  const dreamStore = wrappedStore({ repository, scope, guardTransaction, measure, id: 'experience', create: data => modules.dream.createMemoryMemoryDreamStore(data), snapshot: store => store.load(), readonly: ['load'], mutating: ['save', 'addObservation', 'update'] });
  return { seedStore, reminderStore, dreamStore };
}

// 已确认习惯采用业务版本控制；候选、历史频次和一次性要求不自动进入有效记忆。
export function createCoreMemoryStore({ modules, repository, scope, guardTransaction = async () => {} }) {
  const empty = () => ({ version: 1, updatedAt: '1970-01-01T00:00:00Z', entries: [] });
  return {
    async load() { return (await repository.read(scope, 'core_user', 'confirmed_memory'))?.data || empty(); },
    async commit(input, now) {
      const pending = modules.memoryContracts.normalizePendingMemory(input);
      if (!pending || !Number.isFinite(Date.parse(now))) throw Error('记忆预览无效，请重新核对');
      return repository.transaction(scope, async tx => {
        await guardTransaction(tx);
        const record = await tx.get('core_user', 'confirmed_memory'), snapshot = record?.data || empty();
        const index = snapshot.entries.findIndex(entry => entry.id === (pending.entryId || pending.id)), current = snapshot.entries[index];
        const memory = pending.memory || current?.memory, status = pending.operation === 'revoke' ? 'revoked' : 'active';
        if (current && current.status === status && JSON.stringify(current.memory) === JSON.stringify(memory) && (!pending.entryId || current.revision === pending.expectedRevision + 1)) return structuredClone(current);
        if (pending.expiresAt <= Date.parse(now)) throw Error('记忆预览已过期，请重新核对');
        if (pending.entryId && (!current || current.status !== 'active' || current.revision !== pending.expectedRevision)) throw Error('记忆已经变化，请重新查看');
        if (!memory || !pending.entryId && current) throw Error('记忆来源或版本无效');
        const equal = (a, b) => a.normalize('NFKC').toLowerCase() === b.normalize('NFKC').toLowerCase();
        for (const entry of snapshot.entries.filter(entry => entry.status === 'active' && entry.id !== current?.id)) {
          const old = entry.memory;
          if (pending.operation === 'save' && (memory.kind === 'alias' && old.kind === 'alias' && (equal(memory.alias, old.alias) || equal(memory.canonical, old.alias) || equal(memory.alias, old.canonical)) || memory.kind === old.kind && ['time_window', 'time_boundary'].includes(memory.kind) && memory.scope === old.scope && equal(memory.subject || '', old.subject || '') && (memory.kind !== 'time_window' || memory.window === old.window))) throw Error('该简称或偏好与已有记忆冲突，请修改原条目');
        }
        if (!current && snapshot.entries.length >= 256) throw Error('记忆已达到容量限制，请先核对已有记录');
        const entry = { id: current?.id || pending.id, revision: (current?.revision || 0) + 1, memory, status, confirmedAt: now };
        const entries = [...snapshot.entries]; if (index >= 0) entries[index] = entry; else entries.push(entry);
        await tx.put('core_user', 'confirmed_memory', { version: 1, updatedAt: now, entries }, { expectedRevision: record?.revision || 0 });
        return entry;
      });
    },
  };
}
