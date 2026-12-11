// 独立工作区的聊天同步和幂等记录；与业务状态一同保存，不读取旧微信服务或本机其他工作区。
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { text } from './state.mjs';
import { visibleInvocation } from '../model-policy.mjs';
import { describeEventTime } from '../calendar-connectors/time.mjs';

const CONVERSATION = 'default';
const FOCI = ['calendar', 'todo', 'memory', 'general'];
const MODES = ['auto', 'fast', 'thinking'];
const CONTEXT_LIMITS = Object.freeze({ messages: 20, bytes: 24 * 1024 });
const EVENT_FIELDS = ['id', 'calendarId', 'title', 'start', 'end', 'allDay', 'timezone', 'location', 'busy'];
const TODO_FIELDS = ['id', 'title', 'groupId', 'priority', 'dueDate', 'status'];

// 业务对象只复制有限的标量字段，不能通过扩展对象夹带供应商响应或授权信息。
function publicFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(fields.filter(key => ['string', 'boolean', 'number'].includes(typeof value[key]) && (typeof value[key] !== 'number' || Number.isFinite(value[key])) && (!['id', 'calendarId', 'groupId'].includes(key) || /^[A-Za-z0-9_.:-]{1,500}$/.test(value[key]))).map(key => [key, value[key]]));
}

// facts只能来自已完成的日历查询；来源错误正文、任意扩展和提供商地址不进入历史。
function publicFacts(value) {
  if (!value || value.kind !== 'calendar' || !Array.isArray(value.events) || !value.range || typeof value.complete !== 'boolean') return undefined;
  const range = publicFields(value.range, ['startDate', 'endDate']);
  if (typeof range.startDate !== 'string' || typeof range.endDate !== 'string') return undefined;
  return { kind: 'calendar', range, ...publicFields(value, ['timezone']), events: value.events.map(event => publicFields(event, EVENT_FIELDS)), complete: value.complete, ...(Number.isSafeInteger(value.failedSources) && value.failedSources >= 0 ? { failedSources: value.failedSources } : {}) };
}

// 只有独立分析器已经验证的业务建议能续接，回复正文不能自动升级为建议。
function publicAnalysis(value) {
  if (!value || value.scope !== 'scheduling') return undefined;
  const result = { scope: 'scheduling' };
  for (const key of ['observations', 'suggestions']) {
    const items = value[key];
    if (!Array.isArray(items) || items.length > 20 || items.some(item => !item || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 1000 || !Array.isArray(item.factIds) || item.factIds.length > 50 || item.factIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,500}$/.test(id)))) return undefined;
    result[key] = items.map(item => ({ text: item.text, factIds: [...item.factIds] }));
  }
  return result;
}

// 续接追问保留事项名称和缺失字段，不能借追问正文夹带任意助手回复。
function publicQuestions(value) {
  const fields = new Set(['date', 'start', 'duration', 'task', 'target', 'calendar', 'focus', 'preference', 'window']);
  if (!Array.isArray(value) || value.length > 20 || value.some(item => !item || item.title !== undefined && (typeof item.title !== 'string' || !item.title.trim() || item.title.length > 300) || !Array.isArray(item.missing) || !item.missing.length || item.missing.length > fields.size || item.missing.some(field => !fields.has(field)))) return undefined;
  return value.map(item => ({ ...(typeof item.id === 'string' && /^[A-Za-z0-9_.:-]{1,500}$/.test(item.id) ? { id: item.id } : {}), ...(item.title !== undefined ? { title: item.title } : {}), missing: [...item.missing] }));
}

// 解决记录只能使用明确的问题编号，不能根据标题相似度或用户正文推断。
function publicQuestionIds(value) {
  if (!Array.isArray(value) || value.length > 200 || value.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,500}$/.test(id))) return undefined;
  return [...new Set(value)];
}

// 新问题和旧历史采用相同的编号规则，重启后无需额外索引也能继续引用。
function identifiedQuestions(value, messageId) { return publicQuestions(value)?.map((question, index) => ({ ...question, id: question.id || `${messageId}:q:${index}` })); }

// 模型只接收按真实起止时刻重新核算的时长和本地时间，旧扩展字段不能覆盖计算结果。
function calculatedEventTime(event, fallbackTimezone) {
  try {
    const timezone = event.timezone || fallbackTimezone;
    if (!timezone) return { event, partial: true };
    const calculated = describeEventTime(event, timezone);
    return { event: { ...event, ...publicFields(calculated, ['durationMinutes', 'localStart', 'localEnd', 'timezone']) }, partial: false };
  } catch { return { event, partial: true }; }
}

// 给模型的草案只提供业务内容和回执状态；确认token始终留在既有显示历史中。
async function contextDraft(item, receipts, timezone) {
  const value = item?.draft || item;
  if (!value || typeof value.planId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value.planId) || !['event', 'todo', 'plan', 'ics'].includes(item.kind || value.kind)) return null;
  let receipt, unavailable = false;
  try { receipt = await receipts.get(value.planId); } catch { unavailable = true; }
  const status = !unavailable && !receipt ? 'draft' : ['complete', 'superseded'].includes(receipt?.status) ? receipt.status : 'uncertain';
  const result = { id: value.planId, kind: item.kind || value.kind, ...publicFields(value, ['calendarId']), status };
  if (typeof receipt?.replacementPlanId === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(receipt.replacementPlanId)) result.replacementId = receipt.replacementPlanId;
  if (value.event) {
    result.event = publicFields(value.event, [...EVENT_FIELDS, 'notes']);
    if (Array.isArray(value.event.reminderMinutes) && value.event.reminderMinutes.every(item => Number.isInteger(item) && item >= 0 && item <= 40320)) result.event.reminderMinutes = [...value.event.reminderMinutes];
    const calculated = calculatedEventTime(result.event, timezone);
    result.event = calculated.event; unavailable ||= calculated.partial;
  }
  if (Array.isArray(value.todos)) result.todos = value.todos.map(todo => publicFields(todo, TODO_FIELDS));
  if (typeof value.expiresAt === 'number' && value.expiresAt < Date.now()) result.expired = true;
  return { draft: result, unavailable };
}

// 客户端编号只用于去重，限制字符和长度，避免对象原型或日志格式受到影响。
export function messageIdentity(value) {
  if (value === undefined) return randomUUID();
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value)) throw new Error('消息编号无效');
  return value;
}

// 附件同步只保存用户可见的元数据，不同步文件路径、正文、凭据或上游响应。
export function attachmentMetadata(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 20) throw new Error('附件信息无效');
  return input.map(item => {
    if (!item || typeof item !== 'object') throw new Error('附件信息无效');
    const name = text(item.name, '附件名称', 300), result = { name };
    if (item.size !== undefined) { if (!Number.isSafeInteger(item.size) || item.size < 0) throw new Error('附件大小无效'); result.size = item.size; }
    for (const key of ['type', 'contentStatus']) if (item[key] !== undefined) result[key] = text(item[key], '附件类型', 100, true);
    return result;
  });
}

// 业务草案只保留可核对字段及本工作区签发的确认凭据，过滤任意上游扩展字段。
function publicDraft(item) {
  const result = { kind: item.kind };
  for (const field of ['token', 'expiresAt', 'calendarId']) if (item[field] !== undefined) result[field] = item[field];
  const draft = item.draft || item;
  const eventFields = ['title', 'start', 'end', 'allDay', 'timezone', 'location', 'notes', 'reminderMinutes'];
  const todoFields = ['id', 'title', 'groupId', 'priority', 'dueDate', 'status'];
  const select = (value, fields) => Object.fromEntries(fields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
  const clean = { kind: item.kind };
  for (const field of ['planId', 'calendarId', 'expiresAt']) if (draft[field] !== undefined) clean[field] = draft[field];
  if (draft.event) clean.event = select(draft.event, eventFields);
  if (draft.todos) clean.todos = draft.todos.map(value => select(value, todoFields));
  if (Array.isArray(item.assumptions || draft.assumptions)) { clean.assumptions = (item.assumptions || draft.assumptions).map(value => text(value, '预览说明', 500)); result.assumptions = clean.assumptions; }
  result.draft = clean;
  return result;
}

// 从工作区迁移出独立的显示记录，保留旧模型上下文，不把导入资料升级成系统消息。
export function createChatHistory({ state, save, directory, timezone }) {
  state.chat ||= { version: 1, lastSequence: 0, messages: [], requests: {} };
  const chat = state.chat;
  if (!Array.isArray(chat.messages) || !Number.isSafeInteger(chat.lastSequence) || !chat.requests || typeof chat.requests !== 'object') throw new Error('聊天记录格式无效');
  let previousSequence = 0;
  const knownIds = new Set();
  for (const message of chat.messages) {
    if (!message || typeof message.id !== 'string' || knownIds.has(message.id) || !Number.isSafeInteger(message.sequence) || message.sequence <= previousSequence || !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string') throw new Error('聊天记录顺序或格式无效');
    knownIds.add(message.id); previousSequence = message.sequence;
  }
  if (chat.lastSequence < previousSequence) throw new Error('聊天序号与记录不一致');
  const owner = randomUUID();
  // 服务分配单调序号，客户端不能指定顺序或覆盖已有消息。
  const append = message => { const entry = { ...message, conversationId: CONVERSATION, sequence: ++chat.lastSequence }; chat.messages.push(entry); return entry; };
  // 记录内部原因时不写入用户消息、模型原文、令牌或完整URL。
  const logFailure = async (messageId, error) => {
    const raw = String(error?.message || 'unknown').replace(/https?:\/\/\S+/gi, '[地址已隐藏]').replace(/(bearer\s+)\S+/gi, '$1[已隐藏]').replace(/(["']?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|password|secret)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[已隐藏]');
    const diagnostic = { time: new Date().toISOString(), messageId, name: String(error?.name || 'Error').slice(0, 100), code: String(error?.code || '').slice(0, 100), message: raw.slice(0, 1000) };
    try { await fs.appendFile(path.join(directory, 'chat-errors.ndjson'), `${JSON.stringify(diagnostic)}\n`, { encoding: 'utf8', mode: 0o600 }); }
    catch { console.error('Navi 无法保存聊天错误记录'); }
  };
  // 重复请求只读取已有回执；旧进程留下的处理中记录视为结果未确认。
  const previous = async id => {
    const record = chat.requests[`message:${id}`];
    if (!record) { const existing = chat.messages.find(message => message.id === id); return existing ? { ok: true, duplicate: true, status: existing.imported ? 'imported' : 'recorded', messageId: id, conversationId: CONVERSATION, reply: '这条消息已经记录，不会再次执行。', userMessage: existing, lastSequence: chat.lastSequence } : null; }
    if (record.result) return { ...record.result, duplicate: true, lastSequence: chat.lastSequence };
    if (record.status === 'processing' && record.owner === owner) return { ok: true, duplicate: true, status: 'processing', messageId: id, conversationId: CONVERSATION, reply: '这条消息正在处理，请同步聊天记录查看结果。', lastSequence: chat.lastSequence };
    record.status = 'uncertain';
    const reply = '上次处理发生中断，结果尚未确认。请先同步待办和日历核对，再决定是否用新消息补充要求。';
    let assistant = chat.messages.find(message => message.id === `reply:${id}`);
    if (!assistant) assistant = append({ id: `reply:${id}`, messageId: id, role: 'assistant', text: reply, time: new Date().toISOString(), focus: record.focus, mode: record.mode, failed: true, errorCode: 'CHAT_INTERRUPTED' });
    record.result = { ok: false, status: 'uncertain', errorCode: 'CHAT_INTERRUPTED', messageId: id, conversationId: CONVERSATION, reply, assistantMessage: assistant, lastSequence: chat.lastSequence };
    await save();
    return { ...record.result, duplicate: true };
  };
  return {
    previous,
    // 接受消息后先落盘，模型或网络失败时也能在其他客户端找到原文。
    async begin(input) {
      const id = messageIdentity(input.messageId);
      const duplicate = await previous(id);
      if (duplicate) return { duplicate };
      const focus = input.focus || 'general', mode = input.mode || 'auto';
      if (!FOCI.includes(focus) || !MODES.includes(mode)) throw new Error('Focus 或模型模式无效');
      const modelText = text(input.text, '消息', 24000);
      const display = text(input.displayText ?? input.clientMetadata?.text ?? input.text, '消息', 24000, true);
      const attachments = attachmentMetadata(input.attachments ?? input.clientMetadata?.attachments);
      if (!display && !attachments.length) throw new Error('消息没有文字或附件');
      const userMessage = append({ id, messageId: id, role: 'user', text: display, time: new Date().toISOString(), focus, mode, ...(attachments.length ? { attachments } : {}) });
      chat.requests[`message:${id}`] = { status: 'processing', owner, createdAt: userMessage.time, focus, mode, userId: id };
      await save();
      return { id, modelText, userMessage, focus, mode };
    },
    // 业务变化、回复、草案和完成回执由同一次状态替换写入。
    async complete(started, businessResult) {
      const drafts = (businessResult.drafts || []).map(publicDraft);
      const facts = publicFacts(businessResult.facts);
      const analysis = publicAnalysis(businessResult.analysis);
      const pendingQuestions = identifiedQuestions(businessResult.pendingQuestions, `reply:${started.id}`);
      const resolvedQuestionIds = businessResult.declined === true ? undefined : publicQuestionIds(businessResult.resolvedQuestionIds);
      const contextPartial = businessResult.analysis !== undefined && !analysis || businessResult.pendingQuestions !== undefined && !pendingQuestions || businessResult.declined !== true && businessResult.resolvedQuestionIds !== undefined && !resolvedQuestionIds;
      const modelInvocation = visibleInvocation(businessResult.modelInvocation);
      const publicResult = { ...businessResult, ...(businessResult.facts !== undefined ? { facts } : {}), ...(businessResult.analysis !== undefined ? { analysis } : {}), ...(businessResult.pendingQuestions !== undefined ? { pendingQuestions } : {}), ...(businessResult.resolvedQuestionIds !== undefined ? { resolvedQuestionIds } : {}), ...(modelInvocation ? { modelInvocation } : {}), ...(drafts.length ? { drafts } : {}) };
      const assistantMessage = append({ id: `reply:${started.id}`, messageId: started.id, role: 'assistant', text: businessResult.reply, time: new Date().toISOString(), focus: started.focus, mode: started.mode, ...(facts ? { facts } : {}), ...(analysis ? { analysis } : {}), ...(pendingQuestions ? { pendingQuestions } : {}), ...(resolvedQuestionIds ? { resolvedQuestionIds } : {}), ...(contextPartial ? { contextPartial: true } : {}), ...(drafts.length ? { drafts } : {}), ...(modelInvocation ? { modelInvocation } : {}) });
      const result = { ...publicResult, status: 'complete', messageId: started.id, conversationId: CONVERSATION, userMessage: started.userMessage, assistantMessage, lastSequence: chat.lastSequence };
      chat.requests[`message:${started.id}`] = { status: 'complete', result };
      await save();
      return result;
    },
    // 失败回复只说明实际状态，内部校验和提供商错误不会进入用户聊天。
    async fail(started, error, { uncertain = false, publicReply } = {}) {
      await logFailure(started.id, error);
      const reply = publicReply || (uncertain ? '消息已接收，但保存结果尚未确认。请先同步聊天、待办和日历核对，暂勿重复提交。' : '我保存了这条消息，但没有完成处理。尚未创建日程或待办。请补充要求后重新提交。');
      const oldIndex = chat.messages.findIndex(message => message.id === `reply:${started.id}`);
      let assistantMessage;
      const fields = { id: `reply:${started.id}`, messageId: started.id, role: 'assistant', text: reply, time: new Date().toISOString(), focus: started.focus, mode: started.mode, failed: true, errorCode: uncertain ? 'CHAT_SAVE_UNCERTAIN' : 'CHAT_NOT_CREATED' };
      if (oldIndex >= 0) { assistantMessage = { ...fields, conversationId: CONVERSATION, sequence: chat.messages[oldIndex].sequence }; chat.messages[oldIndex] = assistantMessage; }
      else assistantMessage = append(fields);
      const result = { ok: false, status: uncertain ? 'uncertain' : 'failed', errorCode: fields.errorCode, messageId: started.id, conversationId: CONVERSATION, reply, userMessage: started.userMessage, assistantMessage, lastSequence: chat.lastSequence };
      chat.requests[`message:${started.id}`] = { status: result.status, result };
      try { await save(); } catch { console.error('Navi 无法保存聊天失败回执'); }
      return result;
    },
    // 按服务端序号增量读取；nextSequence用于翻页，lastSequence表示当前记录总进度。
    async list(input = {}) {
      const after = input.afterSequence ?? 0, limit = input.limit ?? 100;
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('聊天同步范围无效');
      for (const [key, record] of Object.entries(chat.requests)) if (record.status === 'processing' && record.owner !== owner) await previous(key.slice('message:'.length));
      const found = chat.messages.filter(message => message.sequence > after), messages = [];
      let bytes = 0;
      for (const message of found) {
        const size = Buffer.byteLength(JSON.stringify(message));
        if (messages.length >= limit || messages.length && bytes + size > 1024 * 1024) break;
        messages.push(message); bytes += size;
      }
      return { ok: true, conversationId: CONVERSATION, messages, hasMore: found.length > messages.length, lastSequence: chat.lastSequence, nextSequence: messages.at(-1)?.sequence ?? after };
    },
    // 只导入明确属于旧独立桌面的消息；旧显示时间缺日期时保留原文而不推断日期。
    async import(input) {
      if (!Array.isArray(input.messages) || input.messages.length > 200 || Buffer.byteLength(JSON.stringify(input.messages)) > 1024 * 1024) throw new Error('每次最多导入 200 条独立桌面聊天，且总量不能超过 1 MB');
      const validated = input.messages.map(message => {
        if (!message || message.backend !== 'v2' || !['user', 'assistant'].includes(message.role)) throw new Error('只能导入本工作区旧 v2 用户和助手消息');
        if (message.id === undefined) throw new Error('历史消息缺少原始编号');
        const id = messageIdentity(message.id), body = text(message.text, '历史消息', 24000, true);
        const focus = FOCI.includes(message.focus) ? message.focus : 'general', mode = MODES.includes(message.mode) ? message.mode : 'auto';
        const entry = { id, role: message.role, text: body, focus, mode, imported: true, importedAt: new Date().toISOString() };
        if (message.time !== undefined) {
          const oldTime = text(message.time, '历史时间', 100, true);
          if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(oldTime) && Number.isFinite(Date.parse(oldTime)) && new Date(`${oldTime.slice(0,10)}T00:00:00Z`).toISOString().slice(0,10) === oldTime.slice(0,10)) entry.time = new Date(oldTime).toISOString();
          else entry.originalTime = oldTime;
        }
        const attachments = attachmentMetadata(message.attachments);
        if (attachments.length) entry.attachments = attachments;
        if (!body && !attachments.length) throw new Error('历史消息没有文字或附件');
        return entry;
      });
      let imported = 0, skipped = 0;
      const known = new Set(chat.messages.map(message => message.id));
      for (const entry of validated) { if (known.has(entry.id)) { skipped++; continue; } known.add(entry.id); append(entry); imported++; }
      if (imported) await save();
      return { ok: true, conversationId: CONVERSATION, imported, skipped, lastSequence: chat.lastSequence };
    },
    // 同工作区各Focus共享最近业务上下文；旧回复正文不能成为新的事实或权限。
    async activeContext(receipts) {
      const recent = chat.messages.slice(-CONTEXT_LIMITS.messages), messages = [], drafts = [], pendingQuestions = [];
      const selectedDrafts = new Set(), selectedMessages = new Set(), selectedQuestions = new Set(), receiptReads = new Map();
      const resolvedQuestions = new Set(), latestQuestions = new Map();
      let contextPartial = chat.messages.length > recent.length;
      // 解决关系来自同工作区已完成业务记录，不能让拒绝或失败消息关闭真实事项。
      for (const message of chat.messages) {
        if (message.role !== 'assistant' || message.failed || message.imported) continue;
        const requestId = message.messageId || (message.id.startsWith('reply:') ? message.id.slice(6) : null);
        const record = requestId ? chat.requests[`message:${requestId}`] : null;
        if (record && record.status !== 'complete' || record?.result?.declined === true || record?.result?.ok === false) continue;
        for (const id of publicQuestionIds(message.resolvedQuestionIds ?? record?.result?.resolvedQuestionIds) || []) resolvedQuestions.add(id);
        for (const question of identifiedQuestions(message.pendingQuestions ?? record?.result?.pendingQuestions, message.id) || []) latestQuestions.set(question.id, message.id);
      }
      // 同一次上下文构造只读取每份草案的一次回执，重复显示记录不增加文件读取。
      const receiptView = { get: id => { if (!receiptReads.has(id)) receiptReads.set(id, Promise.resolve().then(() => receipts.get(id))); return receiptReads.get(id); } };
      // 只借用现有消息和回执，不建立新状态；旧消息仅补回仍需核对的业务对象。
      const project = async (message, activeOnly = false) => {
        const requestId = message.messageId || (message.role === 'user' ? message.id : message.id.startsWith('reply:') ? message.id.slice(6) : null);
        const record = requestId ? chat.requests[`message:${requestId}`] : null;
        if (record?.result?.declined === true) return null;
        const entry = { id: message.id, sequence: message.sequence, role: message.role, focus: message.focus, ...publicFields(message, ['time', 'originalTime']) };
        const additions = [];
        if (message.role === 'user') entry.text = message.text;
        else {
          if (message.failed || ['failed', 'uncertain'].includes(record?.status)) return null;
          if (message.contextPartial) contextPartial = true;
          const facts = activeOnly ? null : publicFacts(message.facts ?? record?.result?.facts);
          if (facts) {
            entry.facts = { ...facts, events: facts.events.map(event => { const calculated = calculatedEventTime(event, facts.timezone || timezone); if (calculated.partial) contextPartial = true; return calculated.event; }) };
          }
          const analysis = activeOnly ? null : publicAnalysis(message.analysis ?? record?.result?.analysis);
          if (analysis) entry.analysis = analysis;
          else if (!activeOnly && message.analysis !== undefined) contextPartial = true;
          const questions = identifiedQuestions(message.pendingQuestions ?? record?.result?.pendingQuestions, message.id);
          const unresolved = questions?.filter(question => !resolvedQuestions.has(question.id) && latestQuestions.get(question.id) === message.id);
          if (unresolved?.length) entry.pendingQuestions = unresolved;
          else if (message.pendingQuestions !== undefined && !questions) contextPartial = true;
          const todos = record?.result?.todos;
          if (!activeOnly && Array.isArray(todos)) entry.todos = todos.map(todo => publicFields(todo, TODO_FIELDS));
          for (const draft of message.drafts || record?.result?.drafts || []) {
            const projected = await contextDraft(draft, receiptView, timezone);
            if (!projected) { contextPartial = true; continue; }
            if (projected.unavailable) contextPartial = true;
            if (activeOnly && !['draft', 'uncertain'].includes(projected.draft.status)) continue;
            additions.push(projected.draft);
          }
          if (additions.length) entry.drafts = additions;
          if (!entry.facts && !entry.analysis && !entry.pendingQuestions && !entry.todos && !entry.drafts) return null;
        }
        return { entry, requestId, additions };
      };
      // 原始消息与活动对象一起计入预算，不能只留下失去指代来源的半条记录。
      const include = entries => {
        const nextMessages = entries.filter(entry => !selectedMessages.has(entry.id));
        const nextDrafts = [], nextQuestions = [], ids = new Set(selectedDrafts), questionIds = new Set(selectedQuestions);
        for (const entry of nextMessages) for (const draft of entry.drafts || []) if (!ids.has(draft.id)) { ids.add(draft.id); nextDrafts.push(draft); }
        for (const entry of nextMessages) for (const question of entry.pendingQuestions || []) if (!questionIds.has(question.id)) { questionIds.add(question.id); nextQuestions.push(question); }
        if (Buffer.byteLength(JSON.stringify({ messages: [...messages, ...nextMessages], drafts: [...drafts, ...nextDrafts], pendingQuestions: [...pendingQuestions, ...nextQuestions], contextPartial: true, limits: CONTEXT_LIMITS })) > CONTEXT_LIMITS.bytes) { contextPartial = true; return false; }
        messages.push(...nextMessages); drafts.push(...nextDrafts); pendingQuestions.push(...nextQuestions);
        for (const entry of nextMessages) selectedMessages.add(entry.id);
        for (const draft of nextDrafts) selectedDrafts.add(draft.id);
        for (const question of nextQuestions) selectedQuestions.add(question.id);
        return true;
      };
      // 草案与追问不会因普通聊天挤出最近窗口；完成、替换记录只在近期出现。
      for (let index = chat.messages.length - recent.length - 1; index >= 0; index--) {
        const message = chat.messages[index];
        if (message.role !== 'assistant') continue;
        const requestId = message.messageId || (message.id.startsWith('reply:') ? message.id.slice(6) : null);
        const result = requestId ? chat.requests[`message:${requestId}`]?.result : null;
        if (!message.drafts?.length && !result?.drafts?.length && !message.pendingQuestions?.length && !result?.pendingQuestions?.length) continue;
        const projected = await project(message, true);
        if (!projected) continue;
        const original = result?.userMessage || chat.messages.find(item => item.role === 'user' && item.id === projected.requestId);
        const user = original ? await project(original) : null;
        if (!user) contextPartial = true;
        if (!include([...(user ? [user.entry] : []), projected.entry])) break;
      }
      // 在活动对象之后填入最近消息，最后按真实服务端序号恢复时间顺序。
      for (const message of [...recent].reverse()) { const projected = await project(message); if (projected) include([projected.entry]); }
      messages.sort((left, right) => left.sequence - right.sequence);
      return { messages, drafts, pendingQuestions, contextPartial, limits: { ...CONTEXT_LIMITS } };
    },
    // 导入内容只作为用户资料提供给模型，绝不成为系统消息或可执行草案。
    importedContext(focus) { return chat.messages.filter(message => message.imported && message.focus === focus).slice(-20).map(message => ({ role: message.role, text: message.text, ...(message.originalTime ? { originalTime: message.originalTime } : {}) })); },
  };
}
