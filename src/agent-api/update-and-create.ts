// 组合修改与创建逐项保存进度；每项沿用原执行器的回读、冲突、未知核对和提醒同步。
import type { CalendarAction, UpdateEventReference } from '../contract/index.js';
import type { CalendarAgentRequest, CalendarAgentResponse } from './types.js';
import type { TurnReceipt } from '../state/turn-receipts.js';
import { createHash, randomUUID } from 'node:crypto';
import { turnMessageKey } from './composed-turn.js';
import { MAX_TURN_RECEIPTS, canEvictTurnReceipt } from '../state/turn-receipts.js';
import { normalizeUpdateAndCreateRecovery } from '../state/update-and-create-recovery.js';
import { contextCandidate, resolveContextEvent } from '../state/business-resolution.js';
import { recoverRelativeUpdate } from './update-recovery.js';
import { recoverCreateReceipt } from './create-recovery.js';
type Combination = Extract<CalendarAction, {type: 'update_and_create_events'}>;
type CombinationRecovery = NonNullable<TurnReceipt['updateAndCreateRecovery']>;

// 子编号绑定父消息与位置，重启和消歧后继续使用同一写入资格。
export function combinationChildMessageId(receipt: Pick<TurnReceipt, 'id' | 'completedCount'>, index = receipt.completedCount) { return receipt.id + ':' + index; }
// 只固定已有引用的真实对象；查询仍在执行前从实际日历匹配，绝不猜测目标。
function pinnedTarget(input: CalendarAgentRequest, target: UpdateEventReference) {
    const t = target, s = input.state.snapshot();
    if (t.kind === 'context_event')
        return resolveContextEvent(s, t.ref, input.now) || null;
    const item = t.kind === 'last_event' ? s.last_event : t.kind === 'recent_event_item' ? s.recent_event_items?.find(item => item.itemNumber === t.itemNumber) : t.kind === 'briefing_item' ? s.briefing_items?.find(item => item.itemNumber === t.itemNumber) : undefined;
    return item?.date && item.startTime ? contextCandidate({ id: item.eventId, title: item.title, start: item.date + ' ' + item.startTime }, 1) || null : null;
}
// 每个实际更新或创建都只在确认成功后推进；等待选择和未知结果不会触发下一步。
export async function executeUpdateAndCreate(input: CalendarAgentRequest, action: Combination, requestId: string, sourceText: string, execute: (step: CalendarAction, childMessageId: string, sourceText: string) => Promise<CalendarAgentResponse>): Promise<CalendarAgentResponse> {
    const original = input.state.snapshot().turn_receipts || [];
    let receipt: TurnReceipt | undefined;
    let recovery: CombinationRecovery | undefined;
    const resume = 'recoveryId' in action ? action : undefined;
    const replies: string[] = [];
    let changed = false;
    const finish = (ok: boolean, reply: string): CalendarAgentResponse => ({ ok, calendarChanged: changed, reply: [...replies, reply].filter(Boolean).join('\n\n'), actionType: 'update_and_create_events', requestId });
    // 父回执的保存必须通过状态合同，不能写完才发现剩余意图被丢弃。
    const persist = async (status: TurnReceipt['status'], count: number, activeIndex?: number) => {
        if (!receipt || !recovery)
            throw Error('缺少组合进度');
        const next: TurnReceipt = { ...receipt, status, completedCount: count, ...(status === 'complete' ? { updateAndCreateRecovery: undefined } : { updateAndCreateRecovery: { ...recovery, ...(activeIndex !== undefined ? { activeIndex } : { activeIndex: undefined }) } }) };
        const records = input.state.snapshot().turn_receipts || [];
        input.state.update({ turn_receipts: [...records.filter(row => row.id !== next.id), next] });
        const saved = input.state.snapshot().turn_receipts?.find(row => row.id === next.id);
        try {
            if (!saved || (status !== 'complete' && !saved.updateAndCreateRecovery))
                throw Error('组合进度超过保存限制');
            if (!input.saveInteractionState) throw Error('缺少组合进度保存接口');
            await input.saveInteractionState();
        }
        catch (error) {
            input.state.update({ turn_receipts: records });
            throw error;
        }
        receipt = saved;
        recovery = saved.updateAndCreateRecovery || recovery;
    };
    if (!input.saveInteractionState)
        return finish(false, '暂时无法保存这轮处理进度，本次没有执行，请稍后再试。');
    if (resume) {
        receipt = original.find(row => row.id === resume.recoveryId);
        if (receipt?.status === 'complete')
            return finish(true, '这轮安排已经处理过，没有重复提交。');
        recovery = receipt?.updateAndCreateRecovery;
        if (!receipt || !recovery)
            return finish(false, '这轮安排的续接记录不完整，我没有重新提交，请先核对日历。');
    }
    else {
        if (!('updates' in action) || !action.updates)
            return finish(false, '这轮组合安排缺少完整内容，尚未执行。');
        recovery = normalizeUpdateAndCreateRecovery({ action, sourceText, targets: action.updates.map(update => pinnedTarget(input, update.target)) });
        if (!recovery)
            return finish(false, '这轮安排暂时无法完整保存，尚未执行，请拆分后再发。');
        const retained = [...original];
        while (retained.length >= MAX_TURN_RECEIPTS) {
            const i = retained.findIndex(row => canEvictTurnReceipt(row, retained));
            if (i < 0)
                return finish(false, '之前还有执行结果待核对，本次没有执行新的组合安排。');
            retained.splice(i, 1);
        }
        input.state.update({ turn_receipts: retained });
        receipt = { id: 'update-create:' + randomUUID(), messageId: turnMessageKey({ ...input, requestId }), status: 'executing', completedCount: 0, operationCount: action.updates.length + action.events.length, createdAt: input.now || new Date().toISOString(), updateAndCreateRecovery: recovery };
        try {
            await persist('executing', 0);
        }
        catch {
            input.state.update({ turn_receipts: original });
            return finish(false, '未能保存这轮进度，本次没有执行，请稍后再试。');
        }
    }
    if (!receipt || !recovery) return finish(false, '这轮安排缺少可核对的处理记录。');
    const startCount = receipt.completedCount, total = receipt.operationCount, updates = recovery.action.updates;
    if (startCount)
        replies.push('之前已处理的部分没有重做，我继续核对剩下的安排。');
    for (let index = startCount; index < total; index++) {
        const childMessageId = combinationChildMessageId(receipt, index), key = createHash('sha256').update(childMessageId).digest('hex');
        let child = input.state.snapshot().turn_receipts?.find(row => row.messageId === key);
        if (!child && resume && recovery.activeIndex === index) {
            await persist('uncertain', index, index);
            return finish(false, '这一步已有提交记录，但核对凭据暂时不完整。我保留了后面的安排，没有再次提交。');
        }
        if (child && child.status !== 'complete') {
            if (child.createRecovery)
                await recoverCreateReceipt({ ...input, messageId: childMessageId }, child, requestId);
            else if (input.state.snapshot().pending_resolution?.status === 'uncertain')
                await recoverRelativeUpdate({ ...input, messageId: childMessageId });
            child = input.state.snapshot().turn_receipts?.find(row => row.messageId === key);
            if (child?.status !== 'complete') {
                await persist('uncertain', index, index);
                return finish(false, '上次这一步的结果还需要核对，我保留了后面的安排，没有重复提交。');
            }
        }
        if (child?.status === 'complete') {
            // 子回执可能先于提醒同步落盘；只核对绑定该子项的期望，不能用另一场的核对结果推进。
            const pending = input.state.snapshot().pending_resolution, expected = pending?.expected;
            if (pending?.status === 'uncertain' && expected && child.id.startsWith('update-recovery:' + createHash('sha256').update(expected.eventId).digest('hex') + ':')) {
                const verified = await recoverRelativeUpdate({ ...input, messageId: childMessageId });
                if (!verified.ok) {
                    await persist('uncertain', index, index);
                    return finish(false, verified.reply);
                }
            }
            if (resume?.target && index === startCount)
                return finish(false, '上一步已经核对完成，这次没有把你的选择套到另一件事上；请明确剩下要处理的事项。');
            await persist(index + 1 === total ? 'complete' : 'executing', index + 1);
            continue;
        }
        let step: CalendarAction;
        if (index < updates.length) {
            const update = updates[index];
            if (resume?.target && index === startCount) {
                if (recovery.activeIndex !== undefined && input.state.snapshot().pending_resolution?.status === 'uncertain')
                    return finish(false, '这一步的结果还需要核对，暂时不能更换目标。');
                recovery.action.updates[index] = { ...update, target: resume.target };
                recovery.targets[index] = pinnedTarget(input, resume.target);
            }
            const selected = recovery.action.updates[index], pin = recovery.targets[index];
            if (pin) {
                const last = input.state.snapshot().last_event;
                input.state.update({ last_event: last?.eventId === pin.eventId ? last : { eventId: pin.eventId, title: pin.title, date: pin.date, startTime: pin.startTime } });
            }
            step = { type: 'update_event', ...selected, ...(pin ? { target: { kind: 'last_event', eventId: pin.eventId } } : {}) };
        }
        else {
            if (resume?.target && index === startCount)
                return finish(false, '剩下的是新建安排，不需要再选择旧日程。');
            step = { type: 'create_event', event: recovery.action.events[index - updates.length] };
        }
        // 写前保存当前项和所有未执行内容；任何保存失败都不能再向日历提交。
        try {
            await persist('executing', index, index);
        }
        catch {
            return finish(false, '未能保存后续进度，我保留了已有结果，尚未继续提交。');
        }
        let result;
        try {
            result = await execute(step, childMessageId, recovery.sourceText);
        }
        catch {
            await persist('uncertain', index, index);
            return finish(false, '这一步的结果还需要核对，我保留了后面的安排，没有继续提交。');
        }
        changed = changed || result.calendarChanged === true;
        replies.push(result.reply);
        const done = result.ok && (index < updates.length ? ['update_event', 'update_recovered'].includes(result.actionType) : ['create_event', 'create_recovered'].includes(result.actionType));
        if (!done) {
            const conflict = input.state.snapshot().pending_conflict;
            if (result.actionType === 'create_conflict' && conflict) {
                input.state.update({ pending_conflict: { ...conflict, combinationChildMessageId: childMessageId } });
            }
            const recorded = input.state.snapshot().turn_receipts?.some(row => row.messageId === key);
            await persist('uncertain', index, recorded ? index : undefined);
            return finish(false, total - index - 1 > 0 ? '我保留了后面' + (total - index - 1) + '项安排，等这一步处理清楚后再继续。' : '我保留了这一步的处理记录，等核对清楚后再继续。');
        }
        // 本项已获执行器确认，及时结束它的旧追问和写后核对，下一项不能继承这份未知标记。
        const pending = input.state.snapshot().pending_resolution, currentReceipt = input.state.snapshot().turn_receipts?.find(row => row.messageId === key);
        const lastId = input.state.snapshot().last_event?.eventId;
        const belongs = pending?.expected && currentReceipt?.id.startsWith('update-recovery:' + createHash('sha256').update(pending.expected.eventId).digest('hex') + ':');
        if (pending && (pending.status !== 'uncertain' && pending.candidates.some(candidate => candidate.eventId === lastId) || belongs && currentReceipt?.status === 'complete'))
            input.state.update({ pending_resolution: undefined });
        const last = input.state.snapshot().last_event;
        if (last?.date && last.startTime) {
            const current = contextCandidate({ id: last.eventId, title: last.title, start: last.date + ' ' + last.startTime }, 1);
            if (current)
                recovery.targets = recovery.targets.map(pin => pin?.eventId === current.eventId ? current : pin);
        }
        try {
            await persist(index + 1 === total ? 'complete' : 'executing', index + 1);
        }
        catch {
            return finish(false, '这一步已经完成，但进度未获保存确认，请先核对日历，不要重复提交。');
        }
    }
    return finish(true, '');
}
// 冲突确认绑定原组合子消息，随后恢复组合时能识别已完成的新建，不会再创建一次。
export function combinationConflictContext(input: CalendarAgentRequest): CalendarAgentRequest {
    const pending = input.state.snapshot().pending_conflict;
    if (!pending?.combinationChildMessageId)
        return input;
    const matched = (input.state.snapshot().turn_receipts || []).find(row => row.status !== 'complete' && row.updateAndCreateRecovery && combinationChildMessageId(row) === pending.combinationChildMessageId && row.completedCount >= row.updateAndCreateRecovery.action.updates.length);
    return matched ? { ...input, messageId: pending.combinationChildMessageId } : input;
}
// 用户明确取消冲突创建时只结束当前子项，后续安排继续保留，不会在恢复时重新创建取消项。
export async function cancelCombinationConflict(input: CalendarAgentRequest, childMessageId: string) {
    const records = input.state.snapshot().turn_receipts || [], parent = records.find(row => row.updateAndCreateRecovery && combinationChildMessageId(row) === childMessageId);
    if (!parent || !parent.updateAndCreateRecovery || parent.completedCount < parent.updateAndCreateRecovery.action.updates.length)
        return;
    const count = parent.completedCount + 1;
    input.state.update({ turn_receipts: records.map(row => row.id !== parent.id ? row : { ...row, completedCount: count, status: count === row.operationCount ? 'complete' : 'uncertain', updateAndCreateRecovery: count === row.operationCount ? undefined : { ...row.updateAndCreateRecovery, activeIndex: undefined } }) });
    await input.saveInteractionState?.();
}
