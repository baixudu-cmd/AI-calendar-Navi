// 更新备注时保留旧文本，回读确认后再交给日历连接器。
import { createHash } from 'node:crypto';
export const UPDATE_NOTES_MAX_LENGTH = 2000;
// 追加与替换不能并存；空白和超长文字不能被静默裁剪或忽略。
export function validAppendNotesPatch(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    if (!Object.hasOwn(value, 'appendNotes'))
        return true;
    const patch = value as Record<string, unknown>;
    return !Object.hasOwn(value, 'notes') && typeof patch.appendNotes === 'string' && patch.appendNotes.trim().length > 0 && patch.appendNotes.length <= UPDATE_NOTES_MAX_LENGTH;
}
// 常规草案归一化仍不认识追加；只有更新合同显式保留已经校验的追加意图。
export function updatePatchNotes<T extends object>(value: { appendNotes?: unknown }, normalized: T): T & { appendNotes?: string } {
    return { ...normalized, ...(typeof value.appendNotes === 'string' ? { appendNotes: value.appendNotes } : {}) };
}
// 只合并完整回读的备注；返回普通notes补丁，绝不向提供方透传appendNotes。
export function resolveAppendedNotes<T extends { appendNotes?: string; notes?: string }>(patch: T, current: { notes?: unknown }): { ok: false; message: string } | { ok: true; patch: Omit<T, "appendNotes"> } {
    if (!validAppendNotesPatch(patch))
        return { ok: false, message: '追加备注需要明确文字，不能同时替换整段备注。' };
    if (current.notes !== undefined && typeof current.notes !== 'string')
        return { ok: false, message: '原备注没有完整读到，尚未修改。' };
    const { appendNotes, ...rest } = patch;
    if (appendNotes === undefined)
        return { ok: true, patch: rest };
    const previous = current.notes || '', notes = previous + (previous && !previous.endsWith('\n') ? '\n' : '') + appendNotes;
    if (notes.length > UPDATE_NOTES_MAX_LENGTH)
        return { ok: false, message: '追加后备注超过2000字，我保留了原备注，尚未修改。' };
    return { ok: true, patch: { ...rest, notes } };
}
// 核对记录只保存追加意图的摘要，不重复保存长备注正文。
export function appendNotesHash(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }
// 相对调整摘要只覆盖固定种类和分钟值，属性顺序不会影响同一意图的核对。
export function relativeAdjustmentHash(value: { kind: string; minutes: number }): string { return appendNotesHash(JSON.stringify([value.kind, value.minutes])); }
