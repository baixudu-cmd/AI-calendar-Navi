// 由原待办填补同一日程的新建字段，保留原写入证据。
import type { CalendarAction, EventDraft } from '../contract/index.js';
import type { SeedLiteItem } from '../seed-lite/index.js';
import type { CalendarAgentRequest } from './types.js';
import { TODO_NOTES_MAX_LENGTH } from '../contract/todo-notes.js';
import { resolveClarifyDraft } from '../contract/clarify-draft.js';
import { getPreparedToolMetadata, setPreparedToolMetadata } from '../state/prepared-tool.js';
// 派生创建只沿用真实父工具种类，不把父项的确认、裸钟点资格或时间依据授给子项。
export function inheritCreationToolOrigin(parent: CalendarAction, child: CalendarAction, sourceText: string) {
    if (!['create_event', 'create_events', 'create_recurring_event'].includes(child.type))
        return;
    if (getPreparedToolMetadata(child))
        return;
    const parentMetadata = getPreparedToolMetadata(parent);
    if (!parentMetadata?.value?.toolName)
        return;
    const origin = { sourceText, value: { toolName: parentMetadata.value.toolName } };
    setPreparedToolMetadata(child, origin);
}
// 一次核对整批来源，再返回完整动作；核对失败时不写日历，也不完成待办来源。
export async function inheritCreationSourceDetails(action: CalendarAction, input: Pick<CalendarAgentRequest, "seedStore" | "state">, confirmTodo = false): Promise<{ ok: true; action: CalendarAction } | { ok: false; message: string }> {
    const events = action.type === 'create_events' ? action.events
        : action.type === 'create_event' || action.type === 'create_recurring_event' ? [action.event] : [];
    if (!events.some(event => event.sourceIds?.some(id => id.startsWith('seed_'))))
        return { ok: true, action };
    let items;
    try {
        items = input.seedStore ? await input.seedStore.list() : input.state.snapshot().seed_items || [];
    }
    catch {
        return { ok: false, message: '我暂时没能读取原待办，先保留着，还没有写入日历。' };
    }
    // 微信单场从待办直接排入时用原题名。预览过后被改名，不能拿旧草稿完成新事项。
    if (confirmTodo && action.type === 'create_event' && action.event.sourceIds?.length === 1) {
        const [id] = action.event.sourceIds;
        if (items.some(item => item.seedId === id && item.title !== action.event.title))
            return { ok: false, message: '这条待办改过名字了。请重新选一下要安排的事项。' };
    }
    const metadata = getPreparedToolMetadata(action);
    const toolName = metadata?.value?.toolName;
    const resolved = [];
    for (const event of events) {
        const reminderOnly = toolName === 'calendar.create_reminder' || !toolName && event.reminderAtStart === true;
        const result = inheritEventDetails(event, items, !reminderOnly && action.type !== 'create_recurring_event');
        if (!result.ok)
            return result;
        resolved.push(result.event);
    }
    if (action.type === 'create_events')
        return inheritedAction(action, { ...action, events: resolved });
    if (action.type === 'create_recurring_event') {
        return inheritedAction(action, { ...action, event: { ...action.event, ...resolved[0], recurrence: action.event.recurrence } });
    }
    if (action.type === 'create_event') {
        return inheritedAction(action, { ...action, event: { ...action.event, ...resolved[0] } });
    }
    return { ok: true, action };
}
// 新动作保留原工具出处，后续续接、冲突和冻结回执仍能使用同一份准备依据。
function inheritedAction(original: CalendarAction, action: CalendarAction) {
    const metadata = getPreparedToolMetadata(original);
    if (metadata)
        setPreparedToolMetadata(action, metadata);
    return { ok: true as const, action };
}
// 省略备注时按来源顺序合并并去重；明确的新备注（包括空串）覆盖原值。
function inheritEventDetails(event: EventDraft, items: readonly SeedLiteItem[], inheritDuration: boolean): { ok: true; event: EventDraft } | { ok: false; message: string } {
    const ids = [...new Set(event.sourceIds?.filter(id => id.startsWith('seed_')) || [])];
    if (!ids.length)
        return { ok: true, event };
    const sources = [];
    for (const id of ids) {
        const matches = items.filter(item => item.seedId === id && item.status !== 'shelved');
        if (matches.length !== 1)
            return { ok: false, message: '原待办已经变化，我还没写入日历。请重新选一下要安排的事项。' };
        sources.push(matches[0]);
    }
    let resolved = event;
    if (inheritDuration && event.endTime === undefined && sources.length === 1 && sources[0].durationMinutes !== undefined) {
        try {
            const draft = resolveClarifyDraft({ durationMinutes: sources[0].durationMinutes }, event);
            if (!draft.endTime)
                return { ok: false, message: '我还没能确认这件事的结束时间，原待办保留着。请补充结束时间。' };
            resolved = { ...event, endTime: draft.endTime, ...(draft.endDate ? { endDate: draft.endDate } : {}) };
        }
        catch {
            return { ok: false, message: '原待办的用时暂时无法核对，我还没写入日历，也保留了原待办。' };
        }
    }
    if (event.notes !== undefined) {
        if (typeof event.notes !== 'string' || event.notes.length > TODO_NOTES_MAX_LENGTH) {
            return { ok: false, message: '这条备注超过了2000字，我先保留原待办。请精简一下备注再安排。' };
        }
        return { ok: true, event: resolved };
    }
    const storedNotes = sources.map(source => source.notes).filter(note => note !== undefined);
    if (!storedNotes.length)
        return { ok: true, event: resolved };
    if (storedNotes.some(note => typeof note !== 'string')) {
        return { ok: false, message: '原待办的备注暂时无法读取，我还没写入日历，也保留了原待办。' };
    }
    const notes = [...new Set(storedNotes)].join('\n');
    if (notes.length > TODO_NOTES_MAX_LENGTH) {
        return { ok: false, message: '原待办的备注超过了2000字，我还没写入日历，也保留了原待办。请先调整备注。' };
    }
    return { ok: true, event: { ...resolved, notes } };
}
