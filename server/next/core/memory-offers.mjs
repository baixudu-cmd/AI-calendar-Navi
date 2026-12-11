// 从夜间整理的排程反馈中挑选可询问的习惯，只在微信明确确认后交给长期记忆保存。
import { localTime } from '../../calendar-connectors/time.mjs';
import { confirmationContext } from '../legacy/state/confirmation-context.js';
import { normalizeBusinessMemory, normalizePendingMemory } from '../legacy/confirmed-memory/contracts.js';

const DAY_MS = 86_400_000;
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

// 晚报只提一个清楚的问题，并指明确认方式。
export async function prepareMemoryOffer(repository, scope, state, at) {
  if (hasPending(state)) return undefined;
  return availableOffer((...args) => repository.read(scope, ...args), at);
}

// 把候选里的结构化时段翻成微信问题，不复述聊天中出现过的具体日程。
export function memoryOfferMessage(offer) {
  const when = windows[offer.window];
  return `最近有好几次，你把事情排到了${when}。以后给你排时间时，要不要优先看${when}？想记下这个习惯就回“记住”。`;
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

// 明确回复晚报约定的“记住”，核对回执后交给既有确认合同。
export async function resolveProactiveMemoryOffer({ repository, scope, sessionId, input, state, acceptedAt }) {
  if (input.authorization?.kind !== 'wechat' || input.text?.trim() !== '记住' || hasPending(state)) return undefined;
  const at = Date.parse(acceptedAt);
  if (!Number.isFinite(at)) return undefined;
  return repository.transaction(scope, async tx => {
    const found = (await tx.get('core_memory_offers', sessionId))?.data;
    if (!found?.offer || found.bindingId !== input.authorization.id || !Number.isSafeInteger(found.sentAt) ||
        found.sentAt > at || at - found.sentAt > DAY_MS || state.conversation_context?.turns?.some(turn => Date.parse(turn.time) > found.sentAt)) return undefined;
    const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
    if (owner?.mode !== 'candidate' || owner.epoch !== found.epoch || owner.route?.bindingId !== found.bindingId ||
        hasConfirmedPlanningWindow(await tx.get('core_user', 'confirmed_memory'))) return undefined;
    const delivery = (await tx.get('deliveries', found.deliveryId))?.data;
    if (delivery?.status !== 'sent' || delivery.sentAt !== found.sentAt || delivery.target?.bindingId !== found.bindingId ||
        delivery.target?.epoch !== found.epoch || delivery.payload?.mode !== 'evening' ||
        delivery.payload.conversationId !== input.conversationId || delivery.payload.memoryOffer?.id !== found.offer.id ||
        delivery.payload.memoryOffer?.window !== found.offer.window) return undefined;
    const memory = normalizeBusinessMemory({ kind: 'time_window', scope: 'planning', window: found.offer.window, mode: 'prefer' });
    const pending = normalizePendingMemory({ id: found.offer.id, operation: 'save', memory, createdAt: acceptedAt, expiresAt: at + 600_000 });
    if (!pending) return undefined;
    const target = confirmationContext({ pending_memory: pending }, acceptedAt).find(item => item.kind === 'memory');
    return { pending, action: { type: 'confirm_memory', confirmed: true, confirmationRef: target.ref } };
  }, { readOnly: true });
}
