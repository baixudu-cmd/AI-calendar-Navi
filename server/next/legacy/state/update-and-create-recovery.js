// 修改并创建的剩余意图保存在原消息回执中；目标只绑定已有真实引用，不从话术推断。
import { normalizeDecision } from '../contract/index.js';
import { contextCandidate } from './business-resolution.js';
export const UPDATE_CREATE_LIMITS = { pending: 8, bytes: 262144, itemBytes: 131072 };
// 恢复只接受完整原动作和逐项绑定，坏记录保留未知资格，不能猜测剩余步骤。
export function normalizeUpdateAndCreateRecovery(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return;
    const v = value, normalized = normalizeDecision(v.action);
    if (!normalized.ok || normalized.action.type !== 'update_and_create_events' || !normalized.action.updates || typeof v.sourceText !== 'string' || !v.sourceText.trim() || v.sourceText.length > 12000 || !Array.isArray(v.targets) || v.targets.length !== normalized.action.updates.length)
        return;
    const targets = [];
    for (const target of v.targets) {
        if (target === null) {
            targets.push(null);
            continue;
        }
        if (!target || typeof target.date !== 'string' || typeof target.startTime !== 'string')
            return;
        const candidate = contextCandidate({ id: target.eventId, title: target.title, start: target.date + ' ' + target.startTime, ...(target.endDate && target.endTime ? { end: target.endDate + ' ' + target.endTime } : {}), ...(target.location ? { location: target.location } : {}) }, target.displayOrder || 1, target.active === true);
        if (!candidate || candidate.ref !== target.ref)
            return;
        targets.push(candidate);
    }
    if (v.activeIndex !== undefined && (!Number.isSafeInteger(v.activeIndex) || v.activeIndex < 0 || v.activeIndex >= normalized.action.updates.length + normalized.action.events.length))
        return;
    const result = { action: normalized.action, sourceText: v.sourceText, targets, ...(v.activeIndex !== undefined ? { activeIndex: v.activeIndex } : {}) };
    return Buffer.byteLength(JSON.stringify(result)) <= UPDATE_CREATE_LIMITS.itemBytes ? result : undefined;
}
