// 独立JSON业务记忆存储采用原子替换和版本核对，不删除撤回记录、不修改原日历状态。
import { readFile, mkdir, open, rename, stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeBusinessMemory, normalizePendingMemory, shape, memoryId, memoryTime, ConfirmedMemoryError } from './contracts.js';
// 文件中的任何非法条目会阻止整份加载，不能把损坏当成空记忆覆盖。
export function normalizeConfirmedMemorySnapshot(value) {
    if (!shape(value, ['version', 'updatedAt', 'entries']) || value.version !== 1 || !memoryTime(value.updatedAt) || !Array.isArray(value.entries) || value.entries.length > 256)
        return;
    const entries = [], seen = new Set();
    for (const e of value.entries) {
        if (!shape(e, ['id', 'revision', 'memory', 'status', 'confirmedAt']) || !memoryId(e.id) || seen.has(e.id) || !Number.isSafeInteger(e.revision) || e.revision < 1 || !['active', 'revoked'].includes(e.status) || !memoryTime(e.confirmedAt))
            return;
        const memory = normalizeBusinessMemory(e.memory);
        if (!memory)
            return;
        seen.add(e.id);
        entries.push({ id: e.id, revision: e.revision, memory, status: e.status, confirmedAt: e.confirmedAt });
    }
    return { version: 1, updatedAt: value.updatedAt, entries };
}
// 同一存储实例按顺序执行，主入口需继续沿用现有工作区请求串行队列。
export function createFileConfirmedMemoryStore(input) {
    if (!isAbsolute(input.path))
        throw Error('长期记忆文件配置无效。');
    let queue = Promise.resolve();
    const load = async () => { try {
        if ((await stat(input.path)).size > 131072)
            throw Error('invalid');
        const snapshot = normalizeConfirmedMemorySnapshot(JSON.parse(await readFile(input.path, 'utf8')));
        if (!snapshot)
            throw Error('invalid');
        return snapshot;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return { version: 1, updatedAt: '1970-01-01T00:00:00Z', entries: [] };
        throw Error('长期记忆读取失败，请稍后核对。');
    } };
    return { load, commit(pending, now) {
            const task = queue.then(async () => {
                const checked = normalizePendingMemory(pending);
                if (!checked || !memoryTime(now))
                    throw Error('记忆预览已失效，请重新核对。');
                const snapshot = await load(), index = checked.entryId ? snapshot.entries.findIndex(e => e.id === checked.entryId) : -1, current = index >= 0 ? snapshot.entries[index] : undefined;
                const prior = checked.entryId ? current : snapshot.entries.find(e => e.id === checked.id), intended = checked.memory || prior?.memory, status = checked.operation === 'revoke' ? 'revoked' : 'active';
                if (prior && intended && prior.status === status && JSON.stringify(prior.memory) === JSON.stringify(intended) && (!checked.entryId || prior.revision === checked.expectedRevision + 1))
                    return structuredClone(prior);
                if (checked.expiresAt <= Date.parse(now))
                    throw new ConfirmedMemoryError('记忆预览已失效，请重新核对。');
                if (checked.entryId && (!current || current.status !== 'active' || current.revision !== checked.expectedRevision))
                    throw new ConfirmedMemoryError('记忆已变化，请重新查看后确认。');
                const memory = checked.memory || current?.memory;
                if (!memory)
                    throw Error('没有有效业务记忆。');
                const others = snapshot.entries.filter(e => e.status === 'active' && e.id !== current?.id);
                const same = (a, b) => a.normalize('NFKC').toLowerCase() === b.normalize('NFKC').toLowerCase();
                if (checked.operation === 'save' && others.some(e => memory.kind === 'alias' && e.memory.kind === 'alias' && (same(memory.alias, e.memory.alias) || same(memory.canonical, e.memory.alias) || same(memory.alias, e.memory.canonical)) || memory.kind === 'time_window' && e.memory.kind === 'time_window' && memory.scope === e.memory.scope && same(memory.subject || '', e.memory.subject || '') && memory.window === e.memory.window || memory.kind === 'time_boundary' && e.memory.kind === 'time_boundary' && memory.scope === e.memory.scope && same(memory.subject || '', e.memory.subject || '')))
                    throw new ConfirmedMemoryError('简称或偏好与已有记录冲突，请修改原条目。');
                if (!current && snapshot.entries.length >= 256)
                    throw Error('长期记忆已满，请先核对现有记录。');
                const entry = { id: current?.id || checked.id, revision: (current?.revision || 0) + 1, memory, status: checked.operation === 'revoke' ? 'revoked' : 'active', confirmedAt: now };
                if (!current && snapshot.entries.some(e => e.id === entry.id))
                    throw Error('这次确认已经处理，请重新查看记忆。');
                const entries = [...snapshot.entries];
                if (index >= 0)
                    entries[index] = entry;
                else
                    entries.push(entry);
                const data = JSON.stringify({ version: 1, updatedAt: now, entries });
                if (Buffer.byteLength(data) > 131072)
                    throw Error('长期记忆超出保存预算。');
                await mkdir(dirname(input.path), { recursive: true, mode: 0o700 });
                const temporary = input.path + '.tmp-' + randomUUID(), file = await open(temporary, 'wx', 0o600);
                try {
                    await file.writeFile(data, 'utf8');
                    await file.sync();
                }
                finally {
                    await file.close();
                }
                await rename(temporary, input.path);
                const directory = await open(dirname(input.path), 'r');
                try {
                    await directory.sync();
                }
                finally {
                    await directory.close();
                }
                return structuredClone(entry);
            });
            queue = task.catch(() => undefined);
            return task;
        } };
}
