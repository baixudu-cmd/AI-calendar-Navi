// 对话操作只组合既有受控业务能力，不接受任意程序或嵌套执行。
import { getPreparedToolMetadata, setPreparedToolMetadata } from "../state/prepared-tool.js";
export const COMPOSABLE_ACTIONS = new Set(['create_event', 'create_recurring_event', 'create_events', 'remember_todo', 'list_events', 'review_agenda', 'clarify']);
// 日期范围必须真实且有界；无日期不能被解释为全部历史。
export function normalizeDialogueQuery(value) { if (!value || typeof value !== 'object' || Array.isArray(value))
    return null; const v = value; const date = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s; if (v.date !== undefined)
    return date(v.date) && v.range === undefined ? { date: v.date } : null; if (v.range && date(v.range.startDate) && date(v.range.endDate) && v.range.endDate >= v.range.startDate && Date.parse(v.range.endDate) - Date.parse(v.range.startDate) <= 30 * 86400000)
    return { range: { startDate: v.range.startDate, endDate: v.range.endDate } }; return null; }
// 只接受一层、最多四步且最多五场直接创建，确认和删除沿用独立流程。
export function normalizeDialogueAction(value, normalize) { const bad = () => ({ ok: false, reason: 'malformed_decision', message: '本轮业务要求还无法核对，尚未执行，请分别说明要处理的事项。' }); if (value.type === 'review_agenda') {
    const query = normalizeDialogueQuery(value);
    return query ? { ok: true, action: { type: 'review_agenda', ...query } } : bad();
} if (value.type === 'conversation_reply') {
    const action = normalizeConversationReply(value);
    return action ? { ok: true, action } : bad();
} if (!Array.isArray(value.actions) || !value.actions.length || value.actions.length > 4)
    return bad(); const actions = []; const seen = new Set(); let creates = 0, clarifying = false; for (const raw of value.actions) {
    if (!raw || typeof raw !== 'object' || !COMPOSABLE_ACTIONS.has(raw.type))
        return bad();
    if (raw.type === 'clarify')
        clarifying = true;
    else if (clarifying)
        return bad();
    const result = normalize(raw);
    if (!result.ok || !COMPOSABLE_ACTIONS.has(result.action.type))
        return bad();
    const action = result.action;
    const meta = getPreparedToolMetadata(raw);
    if (meta)
        setPreparedToolMetadata(action, meta);
    const events = action.type === 'create_events' ? action.events : action.type === 'create_event' || action.type === 'create_recurring_event' ? [action.event] : [];
    creates += events.length;
    if (creates > 5)
        return bad();
    for (const event of events) {
        const key = JSON.stringify([event.title, event.date, event.startTime]);
        if (seen.has(key))
            return bad();
        seen.add(key);
    }
    actions.push(action);
} return { ok: true, action: { type: 'compose_turn', actions } }; }
// 讨论可声明本轮实际日期焦点；简短应答不读取，查询不接收任何写入字段。
export function normalizeConversationReply(value) {
    if (value.kind === 'acknowledge')
        return value.query === undefined ? { type: 'conversation_reply', kind: 'acknowledge' } : null;
    if (value.kind !== 'discuss')
        return null;
    if (value.query === undefined)
        return { type: 'conversation_reply', kind: 'discuss' };
    if (!value.query || typeof value.query !== 'object' || Array.isArray(value.query))
        return null;
    const raw = value.query;
    if (Object.keys(raw).some(key => !['date', 'range'].includes(key)))
        return null;
    if (raw.range !== undefined) {
        if (!raw.range || typeof raw.range !== 'object' || Array.isArray(raw.range) || Object.keys(raw.range).some(key => !['startDate', 'endDate'].includes(key)))
            return null;
    }
    const query = normalizeDialogueQuery(raw);
    return query ? { type: 'conversation_reply', kind: 'discuss', query } : null;
}
