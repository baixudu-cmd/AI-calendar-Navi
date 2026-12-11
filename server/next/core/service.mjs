// 服务端统一日程入口：个人数据共享、会话分别续接、消息持久去重与写前领取。
import { createHash, randomUUID } from 'node:crypto';
import { WECHAT_CHECK_CALENDAR_REPLY } from '../legacy/reply/index.js';
import { createCoreStores, createCoreMemoryStore } from './stores.mjs';
import { createAgentDecisionClient, isWechatBurstBoundary } from '../agent/runner.mjs';
import { restoreBindings, recoveryTarget, targetForAction, updateBindings } from './targets.mjs';
import { effectiveSessionState } from './session.mjs';
import { resolveEveningTodoReview } from './evening-todo-review.mjs';
import { assertProactiveMemoryOffer, closeProactiveMemoryOffer, resolveProactiveMemoryOffer, stateWithProactiveMemoryOffer } from './memory-offers.mjs';
import { loadQueue, readQueue, enqueueTurn, shiftTurns, breakWechatBurst } from './queue.mjs';
import { completeWechatFollowers, silentWechatResult, wechatBurst, wechatBurstBinding } from './wechat-burst.mjs';
import { createTurnTiming } from './timing.mjs';
import {assertPersonalOpenInTransaction} from '../product/personal-contracts.mjs';
import {focusCommand,focusRecordId,readFocus,applyFocusCommand,focusAllowsAction,focusRestrictionReply,assertFocusCalendarWrite} from './focus.mjs';
import { isReminderTarget, recentSentReminder, REMINDER_SOURCE_UNAVAILABLE, scheduleSnooze, scheduleTodoSnooze, stateWithReminder, verifyReminderEvent } from './reminder-follow-up.mjs';
import { validatesSnoozeDuration } from '../legacy/agent-api/update-shift-source.js';

const json = value => JSON.parse(JSON.stringify(value));
const key = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// 公开请求只提供业务标识，可信scope由外部身份模块传入。
function validateInput(input) {
  for (const field of ['conversationId', 'messageId']) if (typeof input[field] !== 'string' || !input[field].trim() || input[field].length > 200 || /[\x00-\x1f\x7f]/.test(input[field])) throw Error('会话或消息编号无效');
  if (typeof input.text !== 'string' || !input.text.trim() || [...input.text].length > 2000) throw Error('请提供2000字以内的日程交代');
  if (input.mode !== undefined && !['auto', 'fast', 'thinking'].includes(input.mode)) throw Error('模型模式无效');
  if (input.inputMode !== undefined && !['text', 'voice_text', 'image_text'].includes(input.inputMode) || input.captureRequested !== undefined && typeof input.captureRequested !== 'boolean' || input.captureRequested === true && input.inputMode !== 'image_text') throw Error('消息来源无效');
}

// 统一入口不启动服务或载入授权，所有外部能力都由宿主注入。
export function createNaviCore({ modules, repository, calendarDirectory, complete, completionFor, clock = () => new Date().toISOString(), leaseMs = 180000, decisionFactory, profileSource, vocabularySource, authorize = async () => true, deferExecution = false, deferWechatExecution = false, wechatDebounceMs = 0, todoRemindersEnabled = false, onTiming, onTimingError }) {
  const pending = new Map();
  const queues = new Map();

  // 并发重投复用当前进程任务，重启后依据持久回执返回结果或未知状态。
  async function run(input, execute) {
    validateInput(input);
    const origin = input.inputMode && input.inputMode !== 'text' ? [{ inputMode: input.inputMode, captureRequested: input.captureRequested === true }] : [];
    const scope = input.scope, turnKey = key([input.conversationId, input.messageId]), fingerprint = key([input.text, input.mode || 'auto', input.attachments || [], ...origin]);
    const flightKey = key([scope, turnKey]), existing = pending.get(flightKey);
    if (existing) { if (existing.fingerprint !== fingerprint) throw Error('同一消息编号不能用于不同内容'); return existing.task; }
    const timing = createTurnTiming({ turnId: key([scope, turnKey]), onTiming, onError: onTimingError });
    const task = timing.measure('request.total', async () => {
      const accepted = await timing.measure('accept', () => accept(input, turnKey, fingerprint));
      if (accepted.existing) return { result: accepted.existing };
      if (!execute) return { result: { ok: true, status: 'queued', conversationId: input.conversationId, messageId: input.messageId, reply: '我已经收到，会按顺序接着处理。' } };
      const scopeKey = key(scope), previous = queues.get(scopeKey) || Promise.resolve();
      const current = previous.catch(() => {}).then(() => processTurn(input, turnKey, fingerprint, timing)), tail = current.catch(() => {});
      queues.set(scopeKey, tail);
      try { return await current; } finally { if (queues.get(scopeKey) === tail) queues.delete(scopeKey); }
    });
    pending.set(flightKey, { task, fingerprint });
    try { return await task; } finally { if (pending.get(flightKey)?.task === task) pending.delete(flightKey); }
  }

  // 接收即保存原话；即使上一轮尚在等待模型，也不会丢掉紧接着发来的补充。
  async function accept(input, turnKey, fingerprint) {
    return repository.transaction(input.scope, async tx => {
      await assertPersonalOpenInTransaction(tx);
      const prior = await tx.get('operations', turnKey);
      if (prior) {
        if (prior.data.fingerprint && prior.data.fingerprint !== fingerprint) throw Error('同一消息编号不能用于不同内容');
        if (prior.data.status !== 'queued') return { existing: await existingResult(prior, () => tx.get('leases', 'core')) };
        await enqueueTurn(tx, turnKey, prior.data.acceptedSequence);
        return {};
      }
      const now = clock();
      const message = await tx.put('messages', 'user_' + turnKey, { role: 'user', conversationId: input.conversationId, messageId: input.messageId, text: input.displayText || input.text, at: now, attachments: input.attachments || [], inputMode: input.inputMode || 'text' });
      const storedInput = json({ conversationId: input.conversationId, messageId: input.messageId, text: input.text, displayText: input.displayText, mode: input.mode, inputMode: input.inputMode, captureRequested: input.captureRequested, attachments: input.attachments, authorization: input.authorization });
      const binding = wechatDebounceMs && !isWechatBurstBoundary(input.text) ? wechatBurstBinding(input) : undefined;
      const wechatSource = binding ? { wechatBurst: { binding, barrier: (await loadQueue(tx)).data.wechatBarrier ?? 0,
        cutoff: Date.parse(now) + wechatDebounceMs } } : {};
      await tx.put('operations', turnKey, { fingerprint, status: 'queued', conversationId: input.conversationId, messageId: input.messageId, acceptedAt: now, acceptedSequence: message.sequence, input: storedInput, ...wechatSource });
      await enqueueTurn(tx, turnKey, message.sequence);
      return {};
    });
  }

  // 在调用模型或日历前保存消息与执行所有权，避免中断后盲目重做。
  async function reserve(input, turnKey, fingerprint) {
    const generation = randomUUID();
    return repository.transaction(input.scope, async tx => {
      await assertPersonalOpenInTransaction(tx);
      const now = clock();
      const prior = await tx.get('operations', turnKey);
      if (prior?.data.status !== 'queued') {
        if (!prior) throw Error('消息尚未持久接收');
        if (prior.data.fingerprint !== fingerprint) throw Error('同一消息编号不能用于不同内容');
        return { existing: await existingResult(prior, () => tx.get('leases', 'core')) };
      }
      const lease = await tx.get('leases', 'core');
      if (lease?.data.until > Date.parse(now)) return { existing: { ok: true, status: 'queued', messageId: input.messageId, conversationId: input.conversationId, reply: '我已经收到这条补充，会接着上一条处理。' } };
      const queue = await loadQueue(tx);
      if (queue.data.turns[0]?.key !== turnKey) return { existing: { ok: true, status: 'queued', messageId: input.messageId, conversationId: input.conversationId, reply: '我已经收到这条补充，会按原来的顺序接着处理。' } };
      const burst = await wechatBurst(tx, queue, prior, now, wechatDebounceMs, async () => {
        const session = await tx.get('core_state', 'session_' + key(input.conversationId));
        return {
          state: effectiveSessionState(modules, session?.data, now),
          readFocus: async () => (await tx.get('conversation_settings', focusRecordId(input.conversationId)))?.data ?? { mode: 'all' },
        };
      });
      if (burst.waitUntil) return { waitUntil: burst.waitUntil, existing: { ok: true, status: 'queued', messageId: input.messageId,
        conversationId: input.conversationId, reply: '我已经收到，会按顺序接着处理。' } };
      // 旧进程越过领取期限后只保留未知事实，不能让状态查询永远显示处理中。
      const abandoned = lease?.data.turnKey ? await tx.get('operations', lease.data.turnKey) : undefined;
      if (abandoned?.data.status === 'processing' && abandoned.data.generation === lease.data.generation) {
        const result = { ok: false, status: 'uncertain', messageId: abandoned.data.messageId, conversationId: abandoned.data.conversationId, reply: WECHAT_CHECK_CALENDAR_REPLY };
        await tx.put('operations', abandoned.id, { ...abandoned.data, status: 'uncertain', result, completedAt: now }, { expectedRevision: abandoned.revision });
        await completeWechatFollowers(tx, abandoned, result, now);
        if (!await tx.get('messages', 'reply_' + abandoned.id)) await tx.put('messages', 'reply_' + abandoned.id, { role: 'assistant', conversationId: abandoned.data.conversationId, messageId: abandoned.data.messageId, text: result.reply, at: now, status: 'uncertain' });
      }
      const followers = burst.followers.map(row => row.id);
      await shiftTurns(tx, queue, [turnKey, ...followers]);
      await tx.put('leases', 'core', { generation, turnKey, until: Date.parse(now) + leaseMs }, { expectedRevision: lease?.revision || 0 });
      await tx.put('operations', turnKey, { ...prior.data, fingerprint, status: 'processing', generation, startedAt: now, ...(followers.length ? { followers } : {}) }, { expectedRevision: prior.revision });
      for (const row of burst.followers) {
        await tx.put('operations', row.id, { ...row.data, status: 'processing', generation, startedAt: now, mergedInto: turnKey }, { expectedRevision: row.revision });
      }
      const combinedText = followers.length ? [prior.data.input.text, ...burst.followers.map(row => row.data.input.text)].join('\n') : undefined;
      return { generation, now, acceptedAt: prior.data.acceptedAt, combinedText };
    });
  }

  // 写入前持续核对领取代际；超时或旧进程失权后不能继续提交。
  async function assertLeaseTx(tx, generation, renew = false) {
      await assertPersonalOpenInTransaction(tx);
      const lease = await tx.get('leases', 'core');
      if (lease?.data.generation !== generation || lease.data.until <= Date.parse(clock())) throw Object.assign(Error('本轮处理权已变化，请先核对结果'), { code: 'LEASE_LOST' });
      if (renew) await tx.put('leases', 'core', { ...lease.data, generation, until: Date.parse(clock()) + leaseMs }, { expectedRevision: lease.revision });
  }

  // 身份复查不持有业务事务，领取检查与所保护的本地修改则在同一事务内完成。
  async function assertLease(scope, generation, authorization, renew = false) {
    if (await authorize(scope, authorization) === false) throw Object.assign(Error('当前身份已失效'), { code: 'AUTHORIZATION_REVOKED' });
    return repository.transaction(scope, tx => assertLeaseTx(tx, generation, renew));
  }

  // 单一业务执行链使用当前个人的日历与存储，查询插话不会覆盖其他会话。
  async function processTurn(input, turnKey, fingerprint, timing) {
    const reserved = await timing.measure('state.reserve', () => reserve(input, turnKey, fingerprint));
    if (reserved.existing) return { result: reserved.existing, waitUntil: reserved.waitUntil };
    if (reserved.combinedText !== undefined) input = { ...input, text: reserved.combinedText };
    const { generation, now } = reserved, { scope, conversationId } = input;
    timing.queueWait(reserved.acceptedAt, now);
    let result, state, target, session, focusControl, focus, focusBlocked = false, focusSelectionRejected = false, focusBlockedOperation, businessStarted = false, modelUnavailable = false;
    let memoryOffer, memoryOfferDecision;
    const sessionId = 'session_' + key(conversationId);
    try {
      await assertLease(scope, generation, input.authorization, true);
      focusControl = focusCommand(input.text);
      if (focusControl) result = {ok:true,status:'complete',actionType:'focus_control',reply:'',messageId:input.messageId,conversationId};
      else {
      focus = await readFocus(repository,scope,conversationId);
      session = await repository.read(scope, 'core_state', sessionId);
      if (session?.data.migration?.requiresReview) throw Object.assign(Error('历史事项还需要核对，暂未恢复执行'), { code: 'MIGRATION_REVIEW_REQUIRED' });
      state = modules.state.createShortTermStateStore(effectiveSessionState(modules, session?.data, now));
      if (input.authorization?.kind === 'wechat') {
        const proactiveView = (await repository.read(scope, 'core_todo_view', sessionId))?.data;
        const shownAt = Date.parse(proactiveView?.shownAt);
        const manualShownAt = Date.parse(state.snapshot().todo_list_view?.shownAt);
        // 只有用户发消息前已见到的列表才能成为编号来源。
        if (Number.isFinite(shownAt) && shownAt <= Date.parse(reserved.acceptedAt) &&
            (!Number.isFinite(manualShownAt) || shownAt > manualShownAt)) state.update({ todo_list_view: proactiveView });
      }
      const originalState = state.snapshot(), bindings = restoreBindings(session?.data, originalState);
      const reminder = await recentSentReminder(repository, scope, input, originalState, reserved.acceptedAt);
      const review = !reminder && input.authorization?.kind === 'wechat'
        ? await resolveEveningTodoReview(repository, scope, sessionId, originalState, reserved.acceptedAt) : undefined;
      // 晚报是另一条已送达的消息，只有没有更新的话题时，简短答复才能单独承接这条建议。
      const memoryOfferSource = { sessionId, input, acceptedAt: reserved.acceptedAt };
      memoryOffer = await resolveProactiveMemoryOffer({ repository, scope, state: originalState, ...memoryOfferSource, now });
      const proactiveMemoryOffer = memoryOffer && {
        id: memoryOffer.pending.id, window: memoryOffer.pending.memory.window, sentAt: new Date(memoryOffer.sentAt).toISOString(),
        directReply: !(session?.data.savedAt >= memoryOffer.sentAt || reminder?.sentAt >= memoryOffer.sentAt || review),
      };
      const offerState = stateWithProactiveMemoryOffer(state, memoryOffer, () => typeof memoryOfferDecision === 'boolean');
      const conversationState = stateWithReminder(review ? stateWithEveningReview(offerState, review) : offerState, reminder);
      target = await calendarDirectory.getDefaultTarget(scope);
      if (!target) throw Object.assign(Error('先连接日历，选一下新日程要记到哪里。'), { code: 'CALENDAR_REQUIRED' });
      const defaultTarget = target, recovery = recoveryTarget(originalState, bindings), adapters = new Map();
      let deciding = false, reminderTarget = false, reminderBlocked = false, reminderRead;
      if (recovery.target) target = recovery.target;
      const beforeWrite = () => timing.measure('state.guard', () => assertLease(scope, generation, input.authorization, true));
      const adapter = async () => {
        const recoveryRead = !deciding && recovery.active;
        if (recoveryRead && recovery.blocked) throw Error('上次写入缺少唯一日历出处，保留未知结果');
        const id = key([target, recoveryRead, reminderTarget]);
        if (!adapters.has(id)) adapters.set(id, await timing.measure('calendar.bind', () => calendarDirectory.bindAdapter(scope, { target, ...(recoveryRead || reminderTarget ? { readTargets: [target] } : {}), beforeWrite })));
        const bound = adapters.get(id); return bound.adapter || bound;
      };
      let mutationIndex = 0;
      const calendar = Object.fromEntries(['listEvents', 'createEvent', 'updateEvent', 'deleteEvent'].map(method => [method, async (...args) => {
        if(method!=='listEvents'){try{assertFocusCalendarWrite(focus);}catch(error){focusBlocked=true;throw error;}}
        await beforeWrite();
        const raw = await adapter();
        // 宿主生成稳定请求号；客户端或模型不能替换供应商幂等身份。
        if (method === 'createEvent') args[1] = { requestId: key([turnKey, target, method, mutationIndex++]) };
        return timing.measure(method === 'listEvents' ? 'calendar.read' : 'calendar.write', () => raw[method](...args));
      }]));
      const guardTransaction = tx => assertLeaseTx(tx, generation);
      // 只核实本轮选中的提醒目标，普通聊天不增加日历请求。
      const verifyReminder = async () => {
        if (!reminder) return undefined;
        await beforeWrite();
        return reminderRead ??= timing.measure('calendar.reminder_source', () => verifyReminderEvent(calendarDirectory, scope, reminder));
      };
      const snoozeReminder = async (minutes, evidence) => {
        if (!validatesSnoozeDuration(input.text, evidence, minutes)) {
          return { ok: false, reply: '你想过多久再提醒？可以直接说“半小时后”。' };
        }
        if (reminder?.todo) return scheduleTodoSnooze({ repository, scope, modules, reminder, minutes, clock, guardTransaction, enabled: todoRemindersEnabled });
        return scheduleSnooze({ repository, scope, reminder, minutes, clock, guardTransaction, verify: verifyReminder });
      };
      const stores = createCoreStores({ modules, repository, scope, guardTransaction, clock, timezone: defaultTarget.timezone || 'Asia/Shanghai', todoRemindersEnabled, measure: timing.measure });
      const memoryStore = createCoreMemoryStore({ modules, repository, scope, guardTransaction: async tx => {
        await guardTransaction(tx);
        if (memoryOfferDecision === true)
          await assertProactiveMemoryOffer(tx, { ...memoryOfferSource, offer: memoryOffer, now: clock() });
      } });
      const save = async () => {
        return timing.measure('state.save', () => repository.transaction(scope, async tx => {
          await assertLeaseTx(tx, generation, true);
          const current = await tx.get('core_state', sessionId);
          const snapshot = state.snapshot();
          updateBindings(bindings, originalState, snapshot, target);
          await tx.put('core_state', sessionId, json({ state: snapshot, target: defaultTarget, bindings, conversationId, savedAt: Date.parse(clock()) }), { expectedRevision: current?.revision || 0 });
        }));
      };
      const upstreamComplete = completionFor ? await timing.measure('model.authorize', () => completionFor(scope)) : complete;
      // 缓存分组由已授权的租户、个人和会话决定，请求正文不能自选归属。
      const cacheKey = upstreamComplete?.modelRequest?.promptCacheKey === true
        ? key(['navi-prompt-cache-v1', scope.tenantId, scope.userId, conversationId]) : undefined;
      const turnComplete = upstreamComplete ? (payload, options) => timing.measure('model', () =>
        upstreamComplete(cacheKey ? { ...payload, prompt_cache_key: cacheKey } : payload, options)) : upstreamComplete;
      const inputOrigin = { type: input.inputMode || 'text', captureRequested: input.captureRequested === true };
      // 在执行时读个人默认档，已接收的消息仍沿用原指纹，重投不会被误判成新交代。
      const mode = input.mode && input.mode !== 'auto' ? input.mode : upstreamComplete?.decisionMode || 'auto';
      // 诊断仅记录固定失败类别和次数，不输出用户原话、模型正文或日程资料。
      const onTrace = trace => {
        if (trace.code === 'FOCUS_RESTRICTED') {
          focusSelectionRejected = true;
          focusBlockedOperation = trace.focusOperation;
        }
        if (trace.event === 'reply_parse_failed') {
          console.warn(JSON.stringify({ event: 'navi_reply_parse_failed', turnId: key([scope, turnKey]),
            code: trace.code, attempt: trace.attempt, retrying: trace.retrying }));
        }
        input.onTrace?.(trace);
      };
      const client = decisionFactory
        ? decisionFactory({ ...input, modules, calendar, ...stores, memoryStore, focus })
        : createAgentDecisionClient({ modules, complete: turnComplete, modelRequest: upstreamComplete?.modelRequest, calendar, seedStore: stores.seedStore, memoryStore, reminderFollowUp: reminder,
            proactiveMemoryOffer, mode, focus, inputOrigin, onTrace, beforeRead: () => assertLease(scope, generation, input.authorization, true) });
      for (const [method, phase] of [['replyToTurn', 'reply'], ['analyzeSchedule', 'analysis']]) if (typeof client[method] === 'function') {
        const call = client[method].bind(client); client[method] = (...args) => timing.measure(phase, () => call(...args));
      }
      const decide = typeof client.decide === 'function' ? client.decide.bind(client) : undefined;
      if (decide) client.decide = async request => {
        // 前置核对限定原来源，新的模型交代再恢复个人当前默认日历。
        deciding = true; target = defaultTarget; reminderTarget = false;
        const decisionRequest = memoryOffer
          ? { ...request, state: { ...request.state, pending_memory: memoryOffer.pending } } : request;
        const action = await timing.measure('decision', () => decide(decisionRequest));
        const metadata = modules.metadata?.getPreparedToolMetadata?.(action);
        if (action?.failureKind === 'unavailable') modelUnavailable = true;
        const scopedAction = reminder?.todo && action?.type === 'snooze_reminder' ? { type: 'manage_todos', operation: 'update' } : action;
        if(!focusAllowsAction(focus,scopedAction)){focusBlocked=true;return {type:'scope_decline'};}
        if(focusSelectionRejected){focusBlocked=true;return {type:'scope_decline'};}
        if (memoryOffer && action?.type === 'confirm_memory' && action.confirmationRef === memoryOffer.confirmationRef)
          memoryOfferDecision = action.confirmed;
        const singleReminderAction = ['request_delete_event', 'update_event'].includes(action?.type) && isReminderTarget(action.target, request.state, reminder, now);
        const combinedReminderAction = action?.type === 'update_and_create_events' && action.updates?.some(update => isReminderTarget(update.target, request.state, reminder, now));
        if ((singleReminderAction || combinedReminderAction) && !await verifyReminder()) {
          reminderBlocked = true;
          return { type: 'scope_decline' };
        }
        if (singleReminderAction) {
          target = reminder.calendarId;
          // 改期继续检查用户所有日历的冲突；删除预览只需要核对原日历。
          reminderTarget = action.type === 'request_delete_event';
          if (action.type === 'request_delete_event') action.confirmed = false;
        } else {
          target = targetForAction({ action, metadata, bindings, defaultTarget, state: request.state });
          reminderTarget = action?.type === 'confirm_delete' && typeof target === 'string' && target === bindings.pending_delete;
          const pending = request.state.pending_delete;
          if (reminderTarget && action.confirmed === true && pending && !('items' in pending)) {
            await beforeWrite();
            const actual = await verifyReminderEvent(calendarDirectory, scope, {
              calendarId: target, eventId: pending.eventId, title: pending.title, start: pending.date + ' ' + pending.startTime,
            });
            if (!actual) { reminderBlocked = true; return { type: 'scope_decline' }; }
          }
        }
        return action;
      };
      businessStarted = true;
      result = await timing.measure('business', () => modules.api.handleCalendarAgentRequest({
        presentation: 'wechat', text: input.text, messageId: input.messageId, requestId: turnKey,
        state: conversationState, calendar, decisionClient: client, seedStore: stores.seedStore,
        wechatReminderStore: stores.reminderStore, snoozeReminder, memoryDreamStore: stores.dreamStore,
        confirmedMemoryStore: memoryStore, secretaryProfileSource: profileSource?.(scope),
        businessVocabularySource: vocabularySource?.(scope), saveInteractionState: save,
        now, timezone: target.timezone || 'Asia/Shanghai', imagePreviewOnly: input.inputMode === 'image_text',
        voiceTranscript: input.inputMode === 'voice_text',
        // 确认草案时沿用预览原来的个人日历，默认日历变更只影响新的交代。
        selectImageDraftCalendar() {
          if (!focusAllowsAction(focus, { type: 'create_event' })) { focusBlocked = true; return false; }
          if (!bindings.pending_image_draft) return false;
          target = bindings.pending_image_draft;
          deciding = true;
          return true;
        },
      }));
      // 服务连接失败不意味着用户少说了条件，避免错误地要求用户重报安排。
      if (modelUnavailable && !result.ok && !result.calendarChanged && result.actionType === 'rejected') {
        result = { ...result, reply: '这会儿没连上日程服务。刚才这条我留着了，稍后可以接着说。' };
        const context = state.snapshot().conversation_context, last = context?.turns.at(-1);
        if (last?.id === input.messageId) state.update({ conversation_context: { ...context, turns: [...context.turns.slice(0, -1), { ...last, assistantText: result.reply }] } });
        // 决策尚未形成动作时也保存失败交代，下一句可以引用原话，但不会获得任何写入授权。
        else {
          const current = modules.conversation.normalizeConversation(context) || { version: 1, turns: [], pending: [], partial: false };
          const failed = { id: input.messageId, text: input.text, time: now, actionType: 'rejected', status: 'failed', assistantText: result.reply, facts: [], queries: [], operations: [] };
          state.update({ conversation_context: modules.conversation.normalizeConversation({ ...current, turns: [...current.turns, failed] }) });
        }
      }
      if(focusBlocked || reminderBlocked){
        result={...result,ok:false,reply:reminderBlocked ? REMINDER_SOURCE_UNAVAILABLE : focusRestrictionReply(focus,focusBlockedOperation)};
        const context=state.snapshot().conversation_context,last=context?.turns.at(-1);
        if(last?.id===input.messageId)state.update({conversation_context:{...context,turns:[...context.turns.slice(0,-1),{...last,assistantText:result.reply}]}});
      }
      await save();
      result = { ...json(result), status: 'complete', messageId: input.messageId, conversationId };
      }
    } catch (error) {
      result = { ok: false, status: businessStarted ? 'uncertain' : 'failed', code: error.code || 'TURN_INCOMPLETE', messageId: input.messageId, conversationId, reply: error.code === 'CALENDAR_REQUIRED' ? error.message : businessStarted ? WECHAT_CHECK_CALENDAR_REPLY : '刚才这条还没开始处理。你可以再发一次。' };
    }
    // 实际结果保存失败时保留processing记录，不能伪造已完成回执。
    await timing.measure('receipt.save', () => repository.transaction(scope, async tx => {
      const current = await tx.get('operations', turnKey), lease = await tx.get('leases', 'core');
      if (current?.data.generation !== generation || lease?.data.generation !== generation) throw Error('本轮处理权已变化，未覆盖新结果');
      if(focusControl&&result.ok){await assertLeaseTx(tx,generation);const applied=await applyFocusCommand(tx,conversationId,focusControl,clock());result={...result,...applied};}
      const completedAt = clock();
      if (memoryOffer && typeof memoryOfferDecision === 'boolean' && result.ok && result.actionType === 'confirm_memory')
        await closeProactiveMemoryOffer(tx, sessionId, memoryOffer, memoryOfferDecision, completedAt);
      await tx.put('operations', turnKey, { ...current.data, status: result.status, result, completedAt }, { expectedRevision: current.revision });
      await completeWechatFollowers(tx, current, result, completedAt);
      await tx.put('messages', 'reply_' + turnKey, { role: 'assistant', conversationId, messageId: input.messageId, text: result.reply, at: clock(), status: result.status });
      await tx.put('leases', 'core', { generation, until: 0 }, { expectedRevision: lease.revision });
    }));
    return { result };
  }

  // 重启或其他工作者暂占领取权后，宿主可以继续处理已经持久接收的消息。
  async function resumeQueued(scope, onWaitUntil) {
    const queue = await readQueue(repository, scope), results = [];
    for (const turn of queue.data.turns) {
      const row = await repository.read(scope, 'operations', turn.key);
      if (!row?.data.input) throw Error('活动消息索引与回执不一致，请先核对');
      // 另一个工作者或同批首条可能已领取这条消息。
      if (row.data.status !== 'queued') continue;
      const { result, waitUntil } = await run({ ...row.data.input, scope }, true);
      results.push(result);
      if (waitUntil) onWaitUntil?.(waitUntil);
      if (['queued', 'pending'].includes(result.status)) break;
    }
    return results;
  }

  // 重投合并后的消息也只读它的回执，执行期间让桥接继续轮询。
  async function existingResult(row, readLease) {
    if (row.data.result) return json(row.data.result);
    const { conversationId, messageId, status } = row.data;
    if (row.data.mergedInto || row.data.followers?.length) {
      const lease = status === 'processing' ? await readLease() : undefined;
      if (lease?.data.generation === row.data.generation && lease?.data.until > Date.parse(clock())) {
        if (row.data.mergedInto) return silentWechatResult(row.data, 'pending', true);
        return { ok: true, status: 'pending', conversationId, messageId, reply: '我还在处理刚才那条，稍等一下。' };
      }
      if (row.data.mergedInto) return silentWechatResult(row.data, 'uncertain', false);
    }
    return { ok: false, status: status === 'historical' ? 'historical' : 'uncertain', conversationId, messageId, reply: status === 'historical' ? '这是一条旧消息。你可以发具体的日期，我帮你查现在的安排。' : WECHAT_CHECK_CALENDAR_REPLY };
  }

  // 增量同步只读消息，不调用模型或日历；游标按实际扫描结果推进。
  async function history(scope, { conversationId = 'default', afterSequence = 0, limit = 100 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Error('历史条数无效');
    const rows = await repository.list(scope, 'messages', { afterSequence, limit });
    return { ok: true, messages: rows.filter(row => row.data.conversationId === conversationId).map(row => ({ ...row.data, sequence: row.sequence })), nextSequence: rows.at(-1)?.sequence || afterSequence, hasMore: rows.length === limit };
  }

  // 查询回执只读取当前个人的稳定消息记录，不恢复队列、不调用模型，也不重新执行业务。
  async function result(scope, { conversationId = 'default', messageId } = {}) {
    for (const value of [conversationId, messageId]) if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) throw Error('会话或消息编号无效');
    const row = await repository.read(scope, 'operations', key([conversationId, messageId]));
    if (!row) return { ok: false, status: 'not_found', conversationId, messageId, reply: '没有找到这条消息的处理记录，我没有重新安排。' };
    if (row.data.status === 'processing') {
      const lease = await repository.read(scope, 'leases', 'core');
      if (!lease?.data || typeof row.data.generation !== 'string' || lease.data.generation !== row.data.generation || !Number.isSafeInteger(lease.data.until) || lease.data.until <= Date.parse(clock())) {
        // 处理完成可能恰好发生在两次读取之间，先核对已提交的回执再判断中断。
        const latest = await repository.read(scope, 'operations', row.id);
        if (latest?.data.result && !['queued', 'processing'].includes(latest.data.status)) return json(latest.data.result);
        if (row.data.mergedInto) return silentWechatResult(row.data, 'uncertain', false);
        return { ok: false, status: 'uncertain', conversationId, messageId, reply: WECHAT_CHECK_CALENDAR_REPLY };
      }
    }
    if (row.data.status === 'processing' && row.data.mergedInto) return silentWechatResult(row.data, 'pending', true);
    if (['queued', 'processing'].includes(row.data.status)) return { ok: true, status: 'pending', conversationId, messageId,
      reply: '我还在处理刚才那条，稍等一下。',
      ...(row.data.status === 'processing' && row.data.input?.authorization?.kind === 'wechat' ? { progressEligible: true } : {}) };
    if (row.data.result) return json(row.data.result);
    return { ok: false, status: row.data.status === 'historical' ? 'historical' : 'uncertain', conversationId, messageId, reply: row.data.status === 'historical' ? '这是一条旧消息。你可以发具体的日期，我帮你查现在的安排。' : WECHAT_CHECK_CALENDAR_REPLY };
  }

  // 状态供各端直接显示，未排待办和未确认事项分别返回。
  async function status(scope, { conversationId = 'default' } = {}) {
    const session = await repository.read(scope, 'core_state', 'session_' + key(conversationId));
    const stores = createCoreStores({ modules, repository, scope });
    return { ok: true, focus: await readFocus(repository,scope,conversationId), state: effectiveSessionState(modules, session?.data, clock()), todos: await stores.seedStore.list(), reminders: await stores.reminderStore.list(), memory: await createCoreMemoryStore({ modules, repository, scope }).load() };
  }
  // 合并宿主的微信也先发入队回执，桌面接口继续等待最终结果。
  const executeInline = input => !(deferExecution || deferWechatExecution && input.authorization?.kind === 'wechat');
  return { handle: async input => (await run(input, executeInline(input))).result, history, status, result, resumeQueued,
    breakWechatBurst: scope => wechatDebounceMs ? repository.transaction(scope, breakWechatBurst) : undefined };
}

// 晚报带来的指代只供当前对话使用，业务动作写入自己的活动事项后立即交回原会话状态。
function stateWithEveningReview(base, review) {
  let visible = true;
  return {
    ...base,
    snapshot() { const state = base.snapshot(); return visible ? { ...state, active_todo: review } : state; },
    update(patch) { if (Object.hasOwn(patch, 'active_todo')) visible = false; base.update(patch); },
  };
}
