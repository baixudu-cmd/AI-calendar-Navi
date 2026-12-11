// 微信队首短窗合并。每条原消息独立保存；同组共用执行权，只在首条发送回复。
import { eligibleDayListPeriod } from '../agent/fast-create.mjs';

const MAX_BURST_MESSAGES = 8, MAX_BURST_TEXT = 2000;
export const DEFAULT_WECHAT_DEBOUNCE_MS = 1400;
export const MAX_WECHAT_DEBOUNCE_MS = 10000;

// 确认和选择正等待答复时，让确认链逐条核对原话。
function awaitsConfirmation(state = {}) {
  return ['pending_delete', 'pending_conflict', 'pending_schedule', 'pending_plan',
    'pending_memory', 'pending_resolution', 'pending_duration_selection', 'pending_image_draft']
    .some(field => Boolean(state[field])) ||
    state.pending_clarification?.missing?.includes('confirmed') ||
    state.conversation_context?.pending?.some(item => item.missing?.includes('confirmed'));
}

// 只有验签后收进队列的纯文本才具备合并资格。
export function wechatBurstBinding(input) {
  if (input.verifiedWechatText !== true || input.inputMode !== 'text' || input.captureRequested ||
      input.attachments?.length || input.authorization?.kind !== 'wechat') return undefined;
  return input.authorization.id;
}

// 一组以首条接收时保存的截止结束，重启和跟随消息都不会延长原等候。
export async function wechatBurst(tx, queue, leader, now, debounceMs, readContext) {
  const source = leader.data.wechatBurst, at = Date.parse(leader.data.acceptedAt);
  if (!debounceMs || !source || !Number.isFinite(at)) return { followers: [] };
  const { state, readFocus } = await readContext();
  if (awaitsConfirmation(state)) return { followers: [] };
  let focus;
  const completeDayList = async input => {
    const period = eligibleDayListPeriod(
      { text: input.text, state, conversation: state.conversation_context },
      { type: input.inputMode, captureRequested: input.captureRequested },
      { mode: 'all' },
    );
    return period && (focus ??= await readFocus()).mode === 'all';
  };
  if (await completeDayList(leader.data.input)) return { followers: [] };
  const cutoff = Number.isSafeInteger(source.cutoff) && source.cutoff > at && source.cutoff - at <= MAX_WECHAT_DEBOUNCE_MS
    ? source.cutoff : at + debounceMs;
  if (Date.parse(now) < cutoff) return { waitUntil: cutoff };
  const followers = [];
  let length = [...leader.data.input.text].length;
  for (const turn of queue.data.turns.slice(1, MAX_BURST_MESSAGES)) {
    const row = await tx.get('operations', turn.key), next = row?.data, identity = next?.wechatBurst;
    if (next?.status !== 'queued' || identity?.binding !== source.binding || identity?.barrier !== source.barrier ||
        next.input?.authorization?.kind !== 'wechat' || next.input.authorization.id !== source.binding ||
        next.conversationId !== leader.data.conversationId || next.input?.mode !== leader.data.input.mode) break;
    const accepted = Date.parse(next.acceptedAt);
    if (!(accepted >= at && accepted < cutoff) || await completeDayList(next.input)) break;
    length += 1 + [...next.input.text].length;
    if (length > MAX_BURST_TEXT) break;
    followers.push(row);
  }
  return { followers };
}

// 逐条返回结果和原消息编号，桥接只给同组首条发送回复。
export function silentWechatResult(data, status, ok) {
  return { ok, status, conversationId: data.conversationId, messageId: data.messageId, delivery: 'silent', reply: '' };
}

// 同事务结束首条与补充消息；过期执行保留未知状态，也不会触发补充消息重跑。
export async function completeWechatFollowers(tx, leader, result, completedAt) {
  for (const id of leader.data.followers ?? []) {
    const row = await tx.get('operations', id);
    if (row?.data.mergedInto !== leader.id || row.data.generation !== leader.data.generation || row.data.status !== 'processing') {
      throw Error('合并消息缺少对应回执，未覆盖原结果');
    }
    const receipt = silentWechatResult(row.data, result.status, result.ok);
    await tx.put('operations', id, { ...row.data, status: result.status, result: receipt, completedAt }, { expectedRevision: row.revision });
  }
}
