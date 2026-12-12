// 早晚报按个人时区调度，发送成功后才保存待办编号和晚报问题。
import { createHash } from 'node:crypto';
import { createDeliveryService } from './index.mjs';
import { createCoreStores } from '../core/stores.mjs';
import { effectiveSessionState } from '../core/session.mjs';
import { memoryOfferMessage, prepareMemoryOffer, rememberMemoryOffer, reserveMemoryOffer } from '../core/memory-offers.mjs';
import { isQuietMorning, nextWeekSummary, withWeekOverview } from './weekend-briefing.mjs';
import { morningTodoSlot } from './briefing-todo-slot.mjs';

export const BRIEFING_DEFAULTS = Object.freeze({ quietWeekendMorning: true, morningTime: '08:30', eveningTime: '20:30', windowMinutes: 10, intervalSeconds: 60, modes: Object.freeze(['morning', 'evening']), conversationId: 'default' });
const keyId = value => createHash('sha256').update(value).digest('hex');
// 属性顺序不改变待办事实，任何字段实际变化都阻止旧快照覆盖新记录。
function stable(value) { return Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value; }
const fingerprint = value => keyId(JSON.stringify(stable(value)));
const fail = () => Object.assign(Error('早晚报个人配置无效，未发送'), { code: 'INVALID_BRIEFING_CONFIG' });

// 宿主配置之外，每个个人接管记录仍须明确开启早晚报。
export function briefingSettings(value, timezone) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['enabled', 'quietWeekendMorning', 'timezone', 'modes', 'morningTime', 'eveningTime', 'windowMinutes', 'intervalSeconds', 'conversationId'].includes(key)) || typeof value.enabled !== 'boolean') throw fail();
  const config = { ...BRIEFING_DEFAULTS, ...value, timezone: value.timezone === undefined ? timezone : value.timezone };
  if (typeof config.quietWeekendMorning !== 'boolean') throw fail();
  if (!Array.isArray(config.modes) || !config.modes.length || config.modes.some(mode => !['morning', 'evening'].includes(mode)) || new Set(config.modes).size !== config.modes.length) throw fail();
  for (const key of ['morningTime', 'eveningTime']) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(config[key])) throw fail();
  if (!Number.isInteger(config.windowMinutes) || config.windowMinutes < 1 || config.windowMinutes > 120 || !Number.isInteger(config.intervalSeconds) || config.intervalSeconds < 1 || config.intervalSeconds > 3600 || typeof config.conversationId !== 'string' || !config.conversationId.trim() || config.conversationId.length > 200 || /[\x00-\x1f\x7f]/.test(config.conversationId)) throw fail();
  try { if (typeof config.timezone !== 'string' || !config.timezone) throw fail(); new Intl.DateTimeFormat('en', { timeZone: config.timezone }); } catch { throw fail(); }
  return config;
}

// 日期与触发窗口都使用个人时区，不借用宿主系统时区。
function localTime(now, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = name => parts.find(part => part.type === name).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, minute: Number(get('hour')) * 60 + Number(get('minute')) };
}
// 晚报沿用旧合同，以明天日期作为去重键。
function targetDay(date, mode) { const day = new Date(date + 'T00:00:00Z'); if (mode === 'evening') day.setUTCDate(day.getUTCDate() + 1); return day.toISOString().slice(0, 10); }
// 同一接管模式、绑定和代际共同决定发送资格。
function sameOwner(owner, target) { return owner?.mode === 'candidate' && owner.epoch === target.epoch && owner.route?.bindingId === target.bindingId && owner.route.receivingAccountId === target.receivingAccountId && owner.route.platformUserId === target.platformUserId && owner.briefing?.enabled === true; }

// 发送器由原受控宿主注入；这里既不读微信凭据，也不创建外层智能体。
export function createBriefingWorker({ repository, modules, calendars, identity, send, clock = Date.now, workerId, memoryOffersEnabled = true, isActive = async () => true }) {
  if (!workerId || typeof send !== 'function' || typeof modules?.proactive?.runProactiveBriefing !== 'function' || !calendars?.bindAdapter || !calendars?.getDefaultTarget) throw Error('早晚报执行配置无效');
  const lastScan = new Map();
  // 发送前再核对接管记录与微信资格，暂停或换代后不能依赖旧扫描资格。
  const delivery = createDeliveryService({ repository, clock, authorizeTransaction: async (tx, row) => {
    if (!row.payload.memoryOffer) return true;
    const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
    if (!sameOwner(owner, row.target)) return false;
    if (!memoryOffersEnabled) return { deferred: true };
    const session = (await tx.get('core_state', 'session_' + fingerprint(row.payload.conversationId)))?.data;
    if (session?.migration?.requiresReview) return { deferred: true };
    const at = clock(), state = effectiveSessionState(modules, session, new Date(at).toISOString());
    return reserveMemoryOffer(tx, row.payload.memoryOffer, at, state);
  }, authorize: async ({ scope, delivery: row }) => {
    if (!await isActive(scope)) return { deferred: true };
    const owner = (await repository.read(scope, 'core_user', 'reminder_owner'))?.data;
    if (!sameOwner(owner, row.target)) return false;
    await identity.assertStoredScope(scope, { authorization: { kind: 'wechat', id: row.target.bindingId } });
    const config = briefingSettings(owner.briefing, row.payload.timezone);
    if (!config.modes.includes(row.payload.mode) || fingerprint(config) !== row.payload.configDigest) return false;
    const local = localTime(clock(), config.timezone), [hour, minute] = config[row.payload.mode + 'Time'].split(':').map(Number), elapsed = local.minute - hour * 60 - minute;
    if (elapsed < 0 || elapsed >= config.windowMinutes || targetDay(local.date, row.payload.mode) !== row.payload.date) return false;
    return true;
  } });

  // 成功回执、去重键和拉回进度原子提交；用户改过的待办逐项保留新值。
  async function reconcile(scope, row) {
    if (row?.data.status !== 'sent' || row.data.payload?.kind !== 'briefing') return;
    await repository.transaction(scope, async tx => {
      const key = row.data.payload.key, id = keyId(key), prior = await tx.get('proactive_sent', id);
      if (prior) { if (prior.data.key !== key || prior.data.status !== 'sent') throw Error('早晚报去重资料需要核对'); return; }
      const owner = (await tx.get('core_user', 'reminder_owner'))?.data;
      if (sameOwner(owner, row.data.target)) {
        const payload = row.data.payload;
        const sessionId = 'session_' + fingerprint(payload.conversationId || BRIEFING_DEFAULTS.conversationId);
        await rememberMemoryOffer(tx, sessionId, row);
        const listed = payload.todoList;
        if (Array.isArray(listed?.ids) && Number.isFinite(Date.parse(listed.shownAt))) {
          const previous = await tx.get('core_todo_view', sessionId);
          if (!(Date.parse(previous?.data.shownAt) > Date.parse(listed.shownAt))) {
            await tx.put('core_todo_view', sessionId, listed, { expectedRevision: previous?.revision || 0 });
          }
        }
        const todos = await tx.get('core_user', 'todos');
        if (todos && Array.isArray(todos.data)) {
          const progress = new Map((payload.seedProgress || []).map(item => [item.seedId, item]));
          const review = payload.eveningReview;
          const shownAt = new Date(row.data.sentAt).toISOString();
          let reviewSent = false;
          const updated = todos.data.map(item => {
            const patch = progress.get(item.seedId);
            const reviewItem = item.seedId === review?.seedId;
            if (!patch && !reviewItem) return item;
            const before = fingerprint(item);
            const after = patch && before === patch.beforeHash ? { ...item, ...patch.after } : item;
            if (!reviewItem || before !== review.beforeHash || after.status === 'shelved') return after;
            reviewSent = true;
            return { ...after, lastEveningReviewAt: shownAt };
          });
          if (fingerprint(updated) !== fingerprint(todos.data)) await tx.put('core_user', 'todos', updated, { expectedRevision: todos.revision });
          if (reviewSent) {
            const previous = await tx.get('core_todo_review', sessionId);
            if (!(Date.parse(previous?.data.shownAt) > row.data.sentAt)) {
              await tx.put('core_todo_review', sessionId, { seedId: review.seedId, shownAt }, { expectedRevision: previous?.revision || 0 });
            }
          }
        }
      }
      await tx.put('proactive_sent', id, { key, status: 'sent', sentAt: row.data.sentAt, deliveryId: row.id }, { expectedRevision: 0 });
    });
  }

  // 重启发生在取得发送回执之后时，增量核对旧回执，避免漏记已送达的拉回进度。
  async function recoverReceipts(scope) {
    const saved = await repository.read(scope, 'core_user', 'briefing_receipt_cursor');
    let cursor = saved?.data.sequence || 0;
    for (let page = 0; page < 5; page++) {
      const rows = await repository.list(scope, 'deliveries', { afterSequence: cursor, limit: 100 });
      for (const row of rows) { await reconcile(scope, row); cursor = Math.max(cursor, row.sequence); }
      if (rows.length < 100) break;
    }
    if (cursor > (saved?.data.sequence || 0)) await repository.transaction(scope, async tx => {
      const current = await tx.get('core_user', 'briefing_receipt_cursor');
      if ((current?.data.sequence || 0) < cursor) await tx.put('core_user', 'briefing_receipt_cursor', { sequence: cursor }, { expectedRevision: current?.revision || 0 });
    });
  }

  // 核对完整日历与当前个人快照；发送前再次核对，过期事实不能成为主动消息。
  async function readFacts(scope, config, targetDate) {
    const bound = await calendars.bindAdapter(scope), adapter = bound.adapter || bound;
    const listed = await adapter.listEvents({ date: targetDate });
    if (!modules.completeness.hasCompleteCalendarList(listed)) throw Object.assign(Error('日历资料未读全，早晚报未发送'), { code: 'BRIEFING_CALENDAR_INCOMPLETE' });
    const stores = createCoreStores({ modules, repository, scope }), seeds = await stores.seedStore.list();
    const { raw, session } = await repository.transaction(scope, async tx => ({ raw: (await tx.get('core_user', 'todos'))?.data || [], session: await tx.get('core_state', 'session_' + fingerprint(config.conversationId)) }));
    if (!Array.isArray(raw) || seeds.length !== raw.length || fingerprint(await modules.seed.createMemorySeedLiteStore(raw).list()) !== fingerprint(seeds)) throw Error('待办资料已变化或需要核对，早晚报未发送');
    if (session?.data.migration?.requiresReview) throw Error('历史事项尚需核对，早晚报未发送');
    const pendingState = effectiveSessionState(modules, session?.data, new Date(clock()).toISOString());
    return { adapter, listed, raw, seeds, pendingState, digest: fingerprint([listed.data, raw, pendingState]) };
  }

  // 原算法只修改副本，发送未知或失败均不推进待办。
  async function prepare(scope, config, mode, today, targetDate, claimed = false) {
    const { adapter, listed, raw, seeds, pendingState, digest } = await readFacts(scope, config, targetDate);
    const active = seeds.filter(item => item.status !== 'shelved');
    // today 已经是用户当地日期，按 UTC 取星期只为避免再按宿主时区偏移。
    const weekday = new Date(today + 'T00:00:00Z').getUTCDay();
    if (mode === 'morning' && config.quietWeekendMorning && [0, 6].includes(weekday) && !listed.data.length &&
        await isQuietMorning({ active, today, timezone: config.timezone, repository, scope })) return undefined;
    const overview = modules.overview.buildStatusOverview({ presentation: 'wechat', state: pendingState, seedItems: active, today, now: new Date(clock()).toISOString(), timezone: config.timezone });
    const availableHabit = mode === 'evening' && memoryOffersEnabled ? await prepareMemoryOffer(repository, scope, pendingState, clock()) : undefined;
    const empty = !availableHabit && !listed.data.length &&
      overview === modules.overview.buildStatusOverview({ presentation: 'wechat', state: {}, seedItems: [], today });
    // 正常只在实际发送前多查一次。周一为空时，若周内另有安排，仍可生成本次晚报。
    const week = mode === 'evening' && weekday === 0 && (claimed || empty)
      ? await nextWeekSummary({ adapter, modules, monday: targetDate }) : undefined;
    if (empty && !week?.count) return undefined;
    const shadow = modules.seed.createMemorySeedLiteStore(seeds);
    let message;
    const result = await modules.proactive.runProactiveBriefing({ presentation: 'wechat', mode, today, now: new Date(clock()).toISOString(), timezone: config.timezone, calendar: { listEvents: async query => { if (query.date !== targetDate) throw Error('早晚报读取日期不一致'); return listed; } }, store: { hasSent: async () => false, markSent: async () => { throw Error('生成器不能提前写入发送回执'); } }, seedStore: shadow, pendingState, commit: false, delivery: { deliver: async value => { message = value; return { ok: true, mode: 'prepared', message: '已生成待发送简报' }; } } });
    if (!result.ok || !result.sent || !message?.message) throw Error('早晚报生成没有完成，未发送');
    const after = await shadow.list(), seedProgress = [];
    for (const item of seeds) {
      const updated = after.find(candidate => candidate.seedId === item.seedId), original = raw.find(candidate => candidate.seedId === item.seedId);
      if (!updated || !original) throw Error('待办来源需要核对，未发送');
      const patch = Object.fromEntries(['pullbackCount', 'lastPullbackAt', 'status'].filter(field => updated[field] !== undefined && updated[field] !== item[field]).map(field => [field, updated[field]]));
      if (Object.keys(patch).length) seedProgress.push({ seedId: item.seedId, beforeHash: fingerprint(original), after: patch });
    }
    const reviewedItem = result.eveningReviewId && raw.find(item => item.seedId === result.eveningReviewId);
    const memoryOffer = reviewedItem ? undefined : availableHabit;
    const rounded = localTime(Math.ceil(clock() / 60000) * 60000, config.timezone);
    const notBefore = rounded.date > today ? '24:00' : [Math.floor(rounded.minute / 60), rounded.minute % 60].map(value => String(value).padStart(2, '0')).join(':');
    const todoSlot = mode === 'morning' ? await morningTodoSlot({ modules, items: active, adapter, listed, today,
      tomorrow: targetDay(today, 'evening'), notBefore, timezone: config.timezone }) : undefined;
    return {
      kind: 'briefing', key: message.key, mode, date: targetDate, timezone: config.timezone, conversationId: config.conversationId,
      configDigest: fingerprint(config), factsDigest: digest,
      message: [withWeekOverview(message.message, week, active, reviewedItem, { now: clock(), today, timezone: config.timezone }), todoSlot, memoryOffer && memoryOfferMessage(memoryOffer)].filter(Boolean).join('\n\n'), seedProgress,
      ...(result.todoList ? { todoList: result.todoList } : {}),
      ...(reviewedItem ? { eveningReview: { seedId: reviewedItem.seedId, beforeHash: fingerprint(reviewedItem) } } : {}),
      ...(memoryOffer ? { memoryOffer } : {}),
    };
  }

  // 每个人沿原一分钟频率扫描，窗口外不读日历；同日同模式跨进程始终使用同一投递编号。
  async function tick(scope) {
    if (!await isActive(scope)) return { active: false, paused: true, sent: 0, uncertain: 0 };
    const owner = (await repository.read(scope, 'core_user', 'reminder_owner'))?.data;
    if (owner?.mode !== 'candidate' || !owner.epoch || !owner.route?.bindingId || owner.briefing?.enabled !== true) return { active: false, sent: 0, uncertain: 0 };
    await identity.assertStoredScope(scope, { authorization: { kind: 'wechat', id: owner.route.bindingId } });
    const target = await calendars.getDefaultTarget(scope);
    if (!target) return { active: true, sent: 0, uncertain: 0 };
    const config = briefingSettings(owner.briefing, target.timezone), now = clock(), scanId = fingerprint([scope, owner.epoch]);
    if (lastScan.has(scanId) && now >= lastScan.get(scanId) && now - lastScan.get(scanId) < config.intervalSeconds * 1000) return { active: true, sent: 0, uncertain: 0 };
    if (lastScan.size >= 500) lastScan.delete(lastScan.keys().next().value);
    lastScan.set(scanId, now);
    await recoverReceipts(scope);
    const local = localTime(now, config.timezone);
    let sent = 0, uncertain = 0;
    for (const mode of config.modes) {
      const [hour, minute] = config[mode + 'Time'].split(':').map(Number), elapsed = local.minute - hour * 60 - minute;
      if (elapsed < 0 || elapsed >= config.windowMinutes) continue;
      const date = targetDay(local.date, mode), key = `briefing:${mode}:${date}`, id = 'briefing_' + keyId(key);
      const prior = await repository.read(scope, 'proactive_sent', keyId(key));
      if (prior) { if (prior.data.key !== key || prior.data.status !== 'sent') throw Error('早晚报去重资料需要核对'); continue; }
      let row = await repository.read(scope, 'deliveries', id);
      if (!row) {
        const payload = await prepare(scope, config, mode, local.date, date);
        if (!payload) continue;
        row = await delivery.enqueue(scope, { id, channel: 'wechat', target: { ...owner.route, epoch: owner.epoch }, payload });
      }
      if (row.data.status === 'failed' && now - row.data.startedAt >= 60000) await delivery.retryNotSent(scope, id, { retryAt: now, maxAttempts: 3 });
      let claim = await delivery.claim(scope, { id, workerId });
      if (claim) {
        // 重新领取后读取当前事实；只有当前代际尚未越过发送边界时才替换旧消息。
        let payload;
        try { payload = await prepare(scope, config, mode, local.date, date, true); }
        catch (error) { await delivery.release(scope, claim, { retryAt: clock() + config.intervalSeconds * 1000, reason: '尚未发送，等待重新核对完整事实。' }); throw error; }
        if (!payload) { await delivery.release(scope, claim, { retryAt: clock() + config.intervalSeconds * 1000, reason: '当前没有待处理事项，尚未发送。' }); continue; }
        claim = await delivery.replaceClaimed(scope, claim, { target: { ...owner.route, epoch: owner.epoch }, payload });
        row = await delivery.dispatch(scope, claim, send);
      } else row = await repository.read(scope, 'deliveries', id);
      await reconcile(scope, row);
      if (claim && row.data.status === 'sent') sent++;
      if (row.data.status === 'uncertain') uncertain++;
    }
    return { active: true, sent, uncertain };
  }
  return { tick };
}
