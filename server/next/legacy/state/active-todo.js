const RETENTION_MS = 86_400_000;
// 磁盘恢复只接受有限字段，不能把扩展内容变成指令或执行权限。
export function normalizeActiveTodo(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return;
    const v = value;
    if (typeof v.seedId !== 'string' || !/^seed_[\w-]{1,150}$/.test(v.seedId) || typeof v.title !== 'string' || !v.title.trim() || v.title.length > 1000 || typeof v.recordedAt !== 'string' || !validInstant(v.recordedAt))
        return;
    if (v.afterTurnId !== undefined && (typeof v.afterTurnId !== 'string' || !v.afterTurnId || v.afterTurnId.length > 200))
        return;
    if (v.targetDate !== undefined && !validDate(v.targetDate))
        return;
    if (v.startTime !== undefined && (typeof v.startTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v.startTime)))
        return;
    if (v.reminderAt !== undefined && (typeof v.reminderAt !== 'string' || !validDate(v.reminderAt.slice(0, 10)) || !/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/.test(v.reminderAt)))
        return;
    return { seedId: v.seedId, title: v.title, recordedAt: v.recordedAt, ...(v.targetDate ? { targetDate: v.targetDate } : {}), ...(v.startTime ? { startTime: v.startTime } : {}), ...(v.reminderAt ? { reminderAt: v.reminderAt } : {}), ...(v.afterTurnId ? { afterTurnId: v.afterTurnId } : {}) };
}
// 新保存待办保留当前真实编号与时间，旧日历对象不会被借作本次事项。
export function createActiveTodo(item, state, now) {
    return { seedId: item.seedId, title: item.title, recordedAt: now || new Date().toISOString(), ...(item.targetDate ? { targetDate: item.targetDate } : {}), ...(item.startTime ? { startTime: item.startTime } : {}), ...(item.reminderAt ? { reminderAt: item.reminderAt } : {}), ...(state.conversation_context?.turns.at(-1)?.id ? { afterTurnId: state.conversation_context.turns.at(-1).id } : {}) };
}
// 同步时从最新真实事项重建展示字段，完成、搁置或移除后立即撤销旧锚点。
export function reconcileActiveTodo(anchor, items) {
    const checked = normalizeActiveTodo(anchor);
    if (!checked)
        return;
    const item = items.find(i => i.seedId === checked.seedId && i.status !== 'shelved');
    if (!item)
        return;
    return { ...createActiveTodo(item, {}, checked.recordedAt), ...(checked.afterTurnId ? { afterTurnId: checked.afterTurnId } : {}) };
}
// 唯一、近期且仍活跃的待办才可作为默认候选；普通查询不会清掉，其他日历写入会切换焦点。
export function activeTodoForDecision(state, now) {
    const items = (state.seed_items || []).filter(i => i.status !== 'shelved');
    if (!items.length)
        return;
    const turns = state.conversation_context?.turns || [];
    let anchor = reconcileActiveTodo(state.active_todo, items);
    // 兼容修复前的单项保存：最近一次成功保存的原文必须只对应一个当前真实来源，不要求旧收件箱为空。
    if (!anchor) {
        const index = turns.map(t => ['seed_lite', 'remember_todo'].includes(t.actionType) && t.status === 'complete').lastIndexOf(true);
        if (index < 0 || !turns[index].time)
            return;
        const matches = items.filter(item => item.sourceText === turns[index].text);
        if (matches.length !== 1)
            return;
        anchor = { ...createActiveTodo(matches[0], {}, turns[index].time), ...(index > 0 ? { afterTurnId: turns[index - 1].id } : {}) };
    }
    const at = Date.parse(now || new Date().toISOString()), recorded = Date.parse(anchor.recordedAt);
    if (!Number.isFinite(at) || at < recorded || at - recorded > RETENTION_MS)
        return;
    const marker = anchor.afterTurnId ? turns.findIndex(t => t.id === anchor.afterTurnId) : -1;
    if (anchor.afterTurnId && marker < 0)
        return;
    const later = turns.slice(marker + 1);
    const source = items.find(i => i.seedId === anchor.seedId);
    // 同一句或同一组合保存的两个事项都仍有效时，没有唯一的“那个”；旧收件箱条目不影响新单项锚点。
    if (source.sourceText && items.filter(i => i.sourceText === source.sourceText && i.createdAt === source.createdAt).length > 1)
        return;
    if (later.some(t => (t.operations || []).filter(o => o.ok && o.type === 'remember_todo').length > 1))
        return;
    if (later.some(t => t.status !== 'failed' && ([t.actionType, ...(t.operations || []).filter(o => o.ok || o.calendarChanged).map(o => o.type)].some(type => ['create_event', 'create_events', 'create_recurring_event', 'update_event', 'update_and_create_events', 'confirm_delete', 'confirm_create', 'confirm_plan', 'confirm_schedule'].includes(type)))))
        return;
    const draft = state.pending_clarification?.createDraft;
    if (draft?.title && draft.title !== anchor.title)
        return;
    return anchor;
}
// 日期与时间必须对应真实日历值，不接受自动滚动日期。
function validDate(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v; }
// 锚点时间需要明确时区，避免重启后使用本机时区猜测有效期。
function validInstant(v) { return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) && validDate(v.slice(0, 10)) && Number.isFinite(Date.parse(v)); }
