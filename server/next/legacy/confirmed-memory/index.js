// 长期业务记忆编排：提出预览、绑定确认、保存成功后回执，偏好从不阻止本轮明确安排。
import { randomUUID } from 'node:crypto';
import { confirmationContext } from '../state/confirmation-context.js';
import { normalizeMemoryAction, memoryTime, ConfirmedMemoryError } from './contracts.js';
export * from './contracts.js';
export * from './store.js';
// 仅展示有限业务含义，用户不需要理解内部存储格式。
function label(memory) {
    if (memory.kind === 'alias')
        return '“' + memory.alias + '”指“' + memory.canonical + '”';
    const subject = memory.subject ? '“' + memory.subject + '”的' : '', scope = subject + (memory.scope === 'meetings' ? '会面' : '规划');
    if (memory.kind === 'time_window')
        return scope + (memory.mode === 'avoid' ? '尽量避开' : '优先选择') + { morning: '上午', afternoon: '下午', evening: '晚上' }[memory.window];
    return scope + '尽量' + [memory.earliestStart ? '不早于' + memory.earliestStart + '开始' : '', memory.latestEnd ? '不晚于' + memory.latestEnd + '结束' : ''].filter(Boolean).join('、');
}
export { label as formatBusinessMemoryLabel };
// 英文简称必须匹配完整词边界，不能从其他单词中推断已确认映射。
function mentioned(query, term) { const word = term.normalize('NFKC').toLowerCase(); let offset = query.indexOf(word); while (offset >= 0) {
    if (!(/[a-z0-9_]/.test(word[0]) && /[a-z0-9_]/.test(query[offset - 1] || '')) && !(/[a-z0-9_]/.test(word.at(-1)) && /[a-z0-9_]/.test(query[offset + word.length] || '')))
        return true;
    offset = query.indexOf(word, offset + 1);
} return false; }
// 未来模型只能使用已确认且仍有效的结构化记忆，不能把频率或候选升为偏好。
export async function loadConfirmedMemoryContext(store, options = {}) {
    const result = { entries: [], available: false, explicitTimesOverride: true, partial: false };
    if (!store)
        return result;
    try {
        const entries = (await store.load()).entries.filter(e => e.status === 'active'), query = (options.text || '').normalize('NFKC').toLowerCase();
        const relevant = entries.filter(e => e.memory.kind !== 'alias' || mentioned(query, e.memory.alias) || mentioned(query, e.memory.canonical)).sort((a, b) => Number(b.memory.kind === 'alias') - Number(a.memory.kind === 'alias'));
        result.available = true;
        const budget = Math.min(options.maxBytes ?? 2048, 2048);
        if (!Number.isSafeInteger(budget) || budget < 128)
            throw Error('budget');
        for (const entry of relevant) {
            const item = { id: entry.id, ref: 'memory:' + entry.id, revision: entry.revision, confirmedAt: entry.confirmedAt, source: 'user_confirmed', memory: entry.memory, ...entry.memory };
            if (result.entries.length >= 8 || Buffer.byteLength(JSON.stringify({ ...result, entries: [...result.entries, item] })) > budget) {
                result.partial = true;
                continue;
            }
            result.entries.push(item);
        }
        return result;
    }
    catch {
        return { ...result, entries: [], available: false, partial: true };
    }
}
// 每次保存或撤回都先明确预览；确认必须绑定当前对象，失败不声称已记住。
export async function handleMemoryAction(input) {
    const now = input.now || new Date().toISOString(), action = normalizeMemoryAction(input.action.type, input.action);
    if (!action || !memoryTime(now))
        return { ok: false, reply: '这条记忆不符合日程业务范围，尚未保存。', actionType: 'manage_memory' };
    if (!input.store)
        return { ok: false, reply: '长期记忆暂时不可用，这次尚未保存。', actionType: action.type };
    try {
        if (action.type === 'confirm_memory') {
            const pending = input.state.snapshot().pending_memory, target = confirmationContext(input.state.snapshot()).find(e => e.kind === 'memory');
            if (!pending || !target || target.ref !== action.confirmationRef)
                return { ok: false, reply: '这份记忆预览已过期或已变化，请重新核对，尚未保存。', actionType: action.type };
            if (!action.confirmed) {
                input.state.update({ pending_memory: undefined });
                await input.saveState?.();
                return { ok: true, reply: '已取消这次记忆变更。', actionType: action.type };
            }
            const entry = await input.store.commit(pending, now);
            input.state.update({ pending_memory: undefined, memory_items: undefined });
            try {
                await input.saveState?.();
            }
            catch {
                console.warn('记忆已保存，确认状态未能同步。');
            }
            return { ok: true, reply: entry.status === 'revoked' ? `已撤回长期记忆：${label(entry.memory)}。` : `已记住：${label(entry.memory)}。本轮明确安排始终优先。`, actionType: action.type };
        }
        const snapshot = await input.store.load(), active = snapshot.entries.filter(e => e.status === 'active');
        if (action.operation === 'list') {
            const listed = [];
            for (const entry of active) {
                const item = { itemNumber: listed.length + 1, entryId: entry.id, revision: entry.revision, label: label(entry.memory) };
                if (listed.length >= 20 || Buffer.byteLength([...listed.map(e => e.itemNumber + '. ' + e.label), item.itemNumber + '. ' + item.label].join('\n')) > 5800)
                    break;
                listed.push(item);
            }
            input.state.update({ memory_items: listed });
            let warning = '';
            try {
                await input.saveState?.();
            }
            catch {
                input.state.update({ memory_items: undefined });
                warning = '本次列表编号未保存，后续修改或撤回前请重新查看记忆。';
            }
            return { ok: true, reply: [active.length ? listed.map(e => e.itemNumber + '. ' + e.label).join('\n') : '目前没有已确认的长期业务记忆。', ...(listed.length < active.length ? ['本次显示前' + listed.length + '条，共' + active.length + '条。'] : []), warning].filter(Boolean).join('\n'), actionType: action.type };
        }
        const current = action.entryId ? active.find(e => e.id === action.entryId) : undefined;
        if (action.entryId && !current)
            return { ok: false, reply: '没有找到这条有效记忆，请先查看当前记录。', actionType: action.type };
        const listed = input.state.snapshot().memory_items?.find(item => item.entryId === action.entryId);
        if (listed && current && listed.revision !== current.revision)
            return { ok: false, reply: '这条记忆在列表显示后已经变化，请重新查看再修改或撤回。', actionType: action.type };
        const pending = { id: 'memory-' + randomUUID(), operation: action.operation === 'revoke' ? 'revoke' : 'save', createdAt: now, expiresAt: Date.parse(now) + 600000, ...(current ? { entryId: current.id, expectedRevision: current.revision } : {}), ...(action.memory ? { memory: action.memory } : {}) };
        const old = input.state.snapshot().pending_memory;
        input.state.update({ pending_memory: pending });
        try {
            await input.saveState?.();
        }
        catch {
            input.state.update({ pending_memory: old });
            throw Error('preview unavailable');
        }
        return { ok: true, reply: `待确认${action.operation === 'revoke' ? '撤回' : current ? '修改' : '记住'}：${label(action.memory || current.memory)}。${action.operation === 'revoke' ? '' : '仅用于今后理解和排程，不改本轮明确安排。'}请确认这条记忆变更。`, actionType: action.type };
    }
    catch (error) {
        return { ok: false, reply: error instanceof ConfirmedMemoryError ? error.message : '这次记忆变更未获保存确认，请查看现有记忆后再试。', actionType: action.type };
    }
}
