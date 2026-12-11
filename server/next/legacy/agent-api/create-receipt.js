import { canEvictTurnReceipt } from '../state/turn-receipts.js';
import { settleContinuationOutcome } from '../state/continuation-outcome.js';
// 普通创建复用既有消息回执：写前保存执行资格，未知结果保留防重放，明确拒绝才释放重试资格。
import { createHash, randomUUID } from "node:crypto";
import { CREATE_RECOVERY_LIMITS, normalizeCreateRecovery, MAX_TURN_RECEIPTS } from "../state/turn-receipts.js";
// 只有真实稳定消息编号才领取凭据；内存直调的旧接口和外层已有执行回执的流程保持兼容。
export async function beginCreateReceipt(input, intent) {
    if (!input.messageId)
        return { ok: true };
    const drafts = intent?.action.type === "create_event" ? [intent.action.event] : intent?.action.type === "create_events" ? intent.action.events : undefined;
    const recovery = drafts ? normalizeCreateRecovery({ items: drafts.map((event, index) => ({ event, attempted: index === 0 })), baselineIds: intent?.baselineIds, defaultReminderLeadMinutes: intent?.defaultReminderLeadMinutes }) : undefined;
    if (drafts && !recovery)
        return { ok: false, reply: "本次创建的核对记录不完整或超过容量，尚未提交日程。" };
    const previous = input.state.snapshot().turn_receipts || [];
    const messageId = createHash("sha256").update(input.messageId || randomUUID()).digest("hex");
    if (previous.some(item => item.messageId === messageId))
        return { ok: false, reply: "这条消息已有处理记录，请先核对上次结果，不要重复提交。" };
    const retained = [...previous];
    const pending = retained.filter(item => item.status !== "complete" && item.createRecovery);
    if (recovery && (pending.length >= CREATE_RECOVERY_LIMITS.pending || Buffer.byteLength(JSON.stringify([...pending.map(item => item.createRecovery), recovery])) + 4096 * (pending.reduce((sum, item) => sum + (item.createRecovery?.items.length || 0), 0) + recovery.items.length) > CREATE_RECOVERY_LIMITS.bytes))
        return { ok: false, reply: "之前仍有创建结果待核对，核对记录已满，本次没有提交新的日程。" };
    while (retained.length >= MAX_TURN_RECEIPTS) {
        const index = retained.findIndex(item => canEvictTurnReceipt(item, retained));
        if (index < 0)
            return { ok: false, reply: "之前仍有创建结果需要核对，本次没有提交新的日程。" };
        retained.splice(index, 1);
    }
    const receipt = { ...(intent?.continuationId ? { continuationId: intent.continuationId } : {}), id: "create:" + randomUUID(), messageId, status: "executing", completedCount: 0, operationCount: 1, createdAt: input.now || new Date().toISOString(), ...(recovery ? { createRecovery: recovery } : {}) };
    input.state.update({ turn_receipts: [...retained, receipt] });
    try {
        await input.saveInteractionState?.();
    }
    catch {
        input.state.update({ turn_receipts: previous.length ? previous : undefined });
        return { ok: false, reply: "未能保存创建进度，本次没有提交日程，请稍后再试。" };
    }
    return { ok: true, receipt: { id: receipt.id } };
}
// 明确成功与部分成功都保留消息防重放；未知结果不能被一次失败响应误当成未写入。
export async function finishCreateReceipt(input, receipt, status) {
    if (!receipt)
        return;
    const previous = input.state.snapshot().turn_receipts || [];
    const current = previous.find(item => item.id === receipt.id);
    // 单项已经取得真实创建回执时，同次保存结束原追问，避免重启后再次显示。
    if (status === 'complete' && current?.createRecovery?.items.length === 1 && current.createRecovery.items.every(item => item.attempted && item.confirmed))
        settleContinuationOutcome(input.state, current.continuationId, { ok: true, calendarChanged: true, actionType: 'create_event' });
    const receipts = status === "not_written" ? previous.filter(item => item.id !== receipt.id) : previous.map(item => item.id === receipt.id ? { ...item, status, completedCount: status === "complete" ? 1 : 0, ...(status === "complete" ? { createRecovery: undefined } : {}) } : item);
    input.state.update({ turn_receipts: receipts.length ? receipts : undefined });
    try {
        await input.saveInteractionState?.();
    }
    catch {
        console.warn("创建进度未获保存确认，既有写前记录仍阻止自动重放。");
    }
}
// 每项调用前保存尝试边界，成功后保存真实事实；抛错也不能把批量后项当成已经执行。
export function trackCreateAttempts(input, receipt, calendar) {
    let index = 0;
    return { ...calendar, async createEvent(event) {
            const current = index++;
            const update = async (patch) => {
                if (!receipt)
                    return;
                const records = input.state.snapshot().turn_receipts || [];
                input.state.update({ turn_receipts: records.map(record => record.id === receipt.id && record.createRecovery ? { ...record, createRecovery: { ...record.createRecovery, items: record.createRecovery.items.map((item, i) => i === current ? { ...item, ...patch } : item) } } : record) });
                try {
                    await input.saveInteractionState?.();
                }
                catch (error) {
                    input.state.update({ turn_receipts: records });
                    throw error;
                }
            };
            const alreadyClaimed = receipt && input.state.snapshot().turn_receipts?.find(record => record.id === receipt.id)?.createRecovery?.items[current]?.attempted;
            try {
                if (!alreadyClaimed)
                    await update({ attempted: true });
            }
            catch {
                return { ok: false, code: 'api_error', message: '未能保存本项执行进度，尚未提交本项日程。' };
            }
            const result = await calendar.createEvent(event);
            if (result.ok) {
                const data = result.data;
                const confirmed = { id: data.id, title: data.title, start: data.start, ...(data.end ? { end: data.end } : {}), ...(typeof data.location === 'string' && data.location.length <= 2000 ? { location: data.location } : {}) };
                try {
                    await update({ confirmed, ...(result.postWriteWarning ? { postWriteWarning: result.postWriteWarning } : {}) });
                }
                catch {
                    console.warn('已创建日程的进度未获保存确认，保留写前核对记录。');
                }
            }
            return result;
        } };
}
