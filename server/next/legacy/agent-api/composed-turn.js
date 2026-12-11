import { canEvictTurnReceipt } from '../state/turn-receipts.js';
// 组合业务沿用既有执行器，写前和每步保存回执；重启后不重复提交同一条消息。
import { getPreparedToolMetadata } from "../state/prepared-tool.js";
import { recordComposedClarification } from '../state/conversation.js';
import { settleContinuationOutcome } from "../state/continuation-outcome.js";
import { createHash, randomUUID } from 'node:crypto';
// 使用稳定消息标识的摘要，不把外部超长编号写入状态合同。
export function turnMessageKey(input) { return createHash('sha256').update(input.messageId || input.requestId || '').digest('hex'); }
// 追问可能在旧兼容流程中补全为创建，因此只有纯查询组合可以省略写前回执。
export async function executeComposedTurn(input, action, trace, requestId, execute) {
    const hasWrites = action.actions.some(a => !['list_events', 'review_agenda'].includes(a.type)), operations = [], replies = [];
    let changed = false, receipt;
    const existing = input.state.snapshot().turn_receipts || [];
    const setReceipt = (value) => { receipt = value; const current = input.state.snapshot().turn_receipts || []; input.state.update({ turn_receipts: [...current.filter(r => r.id !== value.id), value] }); };
    if (hasWrites) {
        if (!input.saveInteractionState)
            return { ok: false, reply: '暂时无法保存这轮处理进度，本次没有执行，请稍后再试。', actionType: 'compose_turn', requestId };
        if (existing.length >= 128 && existing.every(r => r.status !== 'complete'))
            return { ok: false, reply: '之前还有执行结果需要核对，本次没有执行新的组合安排。', actionType: 'compose_turn', requestId };
        // 只淘汰已结束记录，未决结果不能因容量限制而失去防重放保护。
        const keep = [...existing];
        while (keep.length >= 128) {
            const index = keep.findIndex(r => canEvictTurnReceipt(r, keep));
            if (index < 0)
                return { ok: false, reply: '之前还有组合进度需要核对，本次没有执行新的安排。', actionType: 'compose_turn', requestId };
            keep.splice(index, 1);
        }
        input.state.update({ turn_receipts: keep });
        setReceipt({ id: 'turn:' + randomUUID(), messageId: turnMessageKey({ ...input, requestId }), status: 'executing', completedCount: 0, operationCount: action.actions.length, createdAt: input.now || new Date().toISOString() });
        try {
            await input.saveInteractionState();
        }
        catch {
            input.state.update({ turn_receipts: existing });
            return { ok: false, reply: '未能保存这轮进度，本次没有执行，请稍后再试。', actionType: 'compose_turn', requestId };
        }
    }
    const persist = async (status, count) => { if (!receipt)
        return; setReceipt({ ...receipt, status, completedCount: count }); await input.saveInteractionState(); };
    const finish = (ok, reply) => { trace.action = action; trace.operations = operations; return { ok, calendarChanged: changed, reply, actionType: 'compose_turn', requestId }; };
    for (const [index, step] of action.actions.entries()) {
        let result;
        try {
            result = await execute(step);
        }
        catch {
            try {
                await persist('uncertain', index);
            }
            catch {
                console.warn('组合操作结果待核对，进度未获保存确认。');
            }
            return finish(false, replies.join('\n') + '\n这轮处理已中断，当前项的结果需要核对，请先查询日历，不要重复提交整段要求。');
        }
        if (step.type === 'remember_todo') {
            trace.todos = undefined;
            trace.todoCoverage = undefined;
        }
        settleContinuationOutcome(input.state, getPreparedToolMetadata(step)?.continuationId, result);
        // 逐步保留实际追问快照；转创建或转待办的步骤不能再次登记为待补。
        const operationType = step.type === 'clarify' ? (result.actionType === 'seed_lite' ? 'remember_todo' : ['create_event', 'create_events', 'create_recurring_event'].includes(result.actionType) ? result.actionType : step.type) : step.type;
        const clarification = result.actionType === 'clarify' ? input.state.snapshot().pending_clarification : undefined;
        operations.push({ id: requestId + ':' + (index + 1), type: operationType, ok: result.ok, calendarChanged: result.calendarChanged === true, reply: result.reply, ...(clarification ? { clarification: structuredClone(clarification) } : {}), ...(result.postWriteWarning ? { warnings: [result.postWriteWarning] } : {}) });
        replies.push(result.reply);
        changed = changed || result.calendarChanged === true;
        recordComposedClarification({ state: input.state, id: input.messageId || requestId, text: input.text, index, step, operation: operations[operations.length - 1] });
        const stopped = !result.ok || ['create_conflict', 'rejected'].includes(result.actionType);
        if (stopped) {
            try {
                await persist('uncertain', index);
            }
            catch {
                console.warn('组合操作进度未获保存确认。');
            }
            const omitted = action.actions.length - index - 1;
            return finish(false, replies.join('\n') + (omitted ? '\n还有' + omitted + '项尚未执行，请先核对上面的结果。' : ''));
        }
        try {
            await persist(index + 1 === action.actions.length ? 'complete' : 'executing', index + 1);
        }
        catch {
            return finish(false, replies.join('\n') + '\n这轮操作进度未获保存确认，请先核对日历，不要重复提交。');
        }
    }
    return finish(true, replies.join('\n'));
}
