// 从夜间整理的排程反馈中挑选可询问的习惯，只在微信明确确认后交给长期记忆保存。
import { localTime } from '../../calendar-connectors/time.mjs';
import { confirmationContext } from '../legacy/state/confirmation-context.js';
import { normalizeBusinessMemory, normalizePendingMemory } from '../legacy/confirmed-memory/contracts.js';

const DAY_MS = 86_400_000;
const PREVIEW_MS = 600_000;
const candidateId = 'memory-review-candidate';
const lastOfferId = 'memory-review-last-offer';
const windows = { morning: '上午', afternoon: '下午', evening: '晚上' };

// 一次反馈跨几个时段时无法说明用户偏向其中一个时段。
function singleWindow(times) {
  if (!Array.isArray(times) || !times.length) return undefined;
  const values = new Set(times.map(time => {
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time)) return undefined;
    const hour = Number(time.slice(0, 2));
    return hour < 6 ? undefined : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  }));
  return values.size === 1 ? values.values().next().value : undefined;
}

// 只使用实际完成的排程调整，至少有四次、三个不同日期和八成一致的反馈。
export function planningHabitCandidate(observations, at, timezone) {
  const distinct = new Map();
  for (const row of observations) {
    if (row?.ok !== true || !row.requestId || !['schedule_time_changed', 'schedule_option_selected'].includes(row.scheduleFeedback?.kind) ||
        !row.scheduleFeedback.preferredStartTimes?.length) continue;
    const occurredAt = Date.parse(row.observedAt);
    if (!Number.isFinite(occurredAt) || occurredAt < at - 21 * DAY_MS || occurredAt > at) continue;
    distinct.set(row.requestId, row);
  }
  const counts = new Map(Object.keys(windows).map(window => [window, []]));
  for (const row of distinct.values()) {
    const window = singleWindow(row.scheduleFeedback.preferredStartTimes);
    if (window) counts.get(window).push(row);
  }
  for (const [window, hits] of counts) {
    if (hits.length < 4 || hits.length * 5 < distinct.size * 4) continue;
    const days = new Set(hits.map(row => localTime(row.observedAt, timezone).slice(0, 10)));
    if (days.size < 3) continue;
    return {
      id: `memory-planning-${window}`, window,
      samples: hits.length, days: days.size, calculatedAt: at,
    };
  }
}

// 候选和夜间运行回执放进同一事务，过期证据不再产生新问题。
export async function recordNightlyHabitCandidate(tx, observations, at, timezone) {
  const prior = await tx.get('core_user', candidateId);
  const candidate = planningHabitCandidate(Array.isArray(observations) ? observations : [], at, timezone);
  if (candidate || prior?.data.candidate) {
    await tx.put('core_user', candidateId, { candidate: candidate ?? null }, { expectedRevision: prior?.revision ?? 0 });
  }
}

// 有待确认事项时暂不插话，普通活跃待办列表不属于确认事项。
function hasPending(state) {
  return Object.keys(state).some(key => key.startsWith('pending_') && !key.endsWith('_seed_items') && state[key]) ||
    state.conversation_context?.pending?.length || state.turn_receipts?.some(row => row.status !== 'complete');
}

// 已有明确的整体排程习惯时，候选不与用户设置竞争。
function hasConfirmedPlanningWindow(row) {
  return row?.data.entries?.some(entry => entry.status === 'active' && entry.memory?.kind === 'time_window' &&
    entry.memory.scope === 'planning' && !entry.memory.subject);
}

// 检查候选时效和每人的提问频率，已经尝试发送过的同一种习惯不会反复问。
async function availableOffer(get, at) {
  const candidate = (await get('core_user', candidateId))?.data.candidate;
  if (!candidate || !Object.hasOwn(windows, candidate.window) || candidate.id !== `memory-planning-${candidate.window}` ||
      !Number.isSafeInteger(candidate.samples) || candidate.samples < 4 || !Number.isSafeInteger(candidate.days) || candidate.days < 3 ||
      !Number.isSafeInteger(candidate.calculatedAt) || candidate.calculatedAt > at || at - candidate.calculatedAt > 2 * DAY_MS) return undefined;
  const older = (await get('core_user', lastOfferId))?.data.at;
  if (Number.isSafeInteger(older) && at - older < 7 * DAY_MS) return undefined;
  if (await get('core_memory_offer_history', candidate.id) || hasConfirmedPlanningWindow(await get('core_user', 'confirmed_memory'))) return undefined;
  return { id: candidate.id, window: candidate.window };
}

// 晚报只提出针对当前会话的习惯建议。
export async function prepareMemoryOffer(repository, scope, state, at) {
  if (hasPending(state)) return undefined;
  return availableOffer((...args) => repository.read(scope, ...args), at);
}

// 把候选里的结构化时段翻成微信问题，不复述聊天中出现过的具体日程。
export function memoryOfferMessage(offer) {
  const when = windows[offer.window];
  return `最近有好几次，你把事情排到了${when}。以后帮你找时间，要不要优先看${when}？`;
}

// 越过真正发送的边界才占用每周额度，发送结果未知时同样保留额度。
export async function reserveMemoryOffer(tx, offer, at, state) {
  if (hasPending(state)) return { deferred: true };
  const available = await availableOffer((...args) => tx.get(...args), at);
  if (!available || available.id !== offer.id || available.window !== offer.window) return { deferred: true };
  const prior = await tx.get('core_user', lastOfferId);
  await tx.put('core_user', lastOfferId, { at }, { expectedRevision: prior?.revision ?? 0 });
  await tx.put('core_memory_offer_history', offer.id, { at }, { expectedRevision: 0 });
  return true;
}

// 只有微信发送回执能建立可确认的会话来源。
export async function rememberMemoryOffer(tx, sessionId, row) {
  const offer = row.data.payload?.memoryOffer;
  if (!offer || row.data.status !== 'sent' || !Number.isSafeInteger(row.data.sentAt)) return;
  const previous = await tx.get('core_memory_offers', sessionId);
  if (previous?.data.sentAt >= row.data.sentAt) return;
  await tx.put('core_memory_offers', sessionId, { deliveryId: row.id, sentAt: row.data.sentAt, offer,
    bindingId: row.data.target.bindingId, epoch: row.data.target.epoch }, { expectedRevision: previous?.revision ?? 0 });
}

// 候选必须来自本会话真实送达的晚报，且原微信绑定仍有效。
async function openDeliveredOffer(tx, { sessionId, input, acceptedAt, now }) {
  const found = (await tx.get('core_memory_offers', sessionId))?.data;
  const accepted = Date.parse(acceptedAt), at = Date.parse(now);
  if (!Number.isFinite(accepted) || !Number.isFinite(at) || !found?.offer || found.closedAt !== undefined ||
      found.bindingId !== input.authorization.id || !Number.isSafeInteger(found.sentAt) ||
      found.sentAt > accepted || Math.max(accepted, at) >= found.sentAt + DAY_MS) return undefined;
  const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
  if (owner?.mode !== 'candidate' || owner.epoch !== found.epoch || owner.route?.bindingId !== found.bindingId ||
      hasConfirmedPlanningWindow(await tx.get('core_user', 'confirmed_memory'))) return undefined;
  const delivery = (await tx.get('deliveries', found.deliveryId))?.data;
  if (delivery?.status !== 'sent' || delivery.sentAt !== found.sentAt || delivery.target?.bindingId !== found.bindingId ||
      delivery.target?.epoch !== found.epoch || delivery.payload?.mode !== 'evening' ||
      delivery.payload.conversationId !== input.conversationId || delivery.payload.memoryOffer?.id !== found.offer.id ||
      delivery.payload.memoryOffer?.window !== found.offer.window) return undefined;
  return found;
}

// 只把有效建议投影到本轮，确认和拒绝由模型选择并带上该轮的准确引用。
export async function resolveProactiveMemoryOffer({ repository, scope, sessionId, input, state, acceptedAt, now = acceptedAt }) {
  if (input.authorization?.kind !== 'wechat' || input.inputMode === 'image_text' || hasPending(state)) return undefined;
  return repository.transaction(scope, async tx => {
    const found = await openDeliveredOffer(tx, { sessionId, input, acceptedAt, now });
    if (!found) return undefined;
    const memory = normalizeBusinessMemory({ kind: 'time_window', scope: 'planning', window: found.offer.window, mode: 'prefer' });
    const pending = normalizePendingMemory({ id: found.offer.id, operation: 'save', memory, createdAt: now,
      expiresAt: Math.min(Date.parse(now) + PREVIEW_MS, found.sentAt + DAY_MS) });
    if (!pending) return undefined;
    const [target] = confirmationContext({ pending_memory: pending }, now);
    return { pending, confirmationRef: target.ref, deliveryId: found.deliveryId, sentAt: found.sentAt };
  }, { readOnly: true });
}

// 只有模型选中这条建议时，确认执行器才看得到预览；普通查询和回复不显示它。
export function stateWithProactiveMemoryOffer(base, offer, selected) {
  if (!offer) return base;
  let visible = true;
  return {
    ...base,
    snapshot() { const state = base.snapshot(); return visible && selected() ? { ...state, pending_memory: offer.pending } : state; },
    update(patch) { if (Object.hasOwn(patch, 'pending_memory')) visible = false; base.update(patch); },
  };
}

// 写入长期记忆前在同一事务内再次核对发送来源和实际有效期。
export async function assertProactiveMemoryOffer(tx, { sessionId, input, acceptedAt, now, offer }) {
  const current = await openDeliveredOffer(tx, { sessionId, input, acceptedAt, now });
  if (current?.deliveryId !== offer.deliveryId || Date.parse(now) >= offer.pending.expiresAt)
    throw Error('待确认习惯已经变化或过期');
}

// 确认结果和关闭建议一起落账，拒绝之后重投也不能复活旧建议。
export async function closeProactiveMemoryOffer(tx, sessionId, offer, confirmed, now) {
  const current = await tx.get('core_memory_offers', sessionId);
  if (current?.data.deliveryId !== offer.deliveryId || current.data.closedAt !== undefined) return;
  await tx.put('core_memory_offers', sessionId, { ...current.data, closedAt: Date.parse(now), confirmed },
    { expectedRevision: current.revision });
}
