// 回复事实投影保留本轮读取范围和各类业务状态，不转发账户、令牌或任意状态扩展。
import { normalizePendingMemory, normalizeBusinessMemory, formatBusinessMemoryLabel } from '../confirmed-memory/index.js';
import { conversationChangesOf } from '../state/conversation.js';
import { validClarifyDuration } from '../contract/clarify-draft.js';
import { calendarDayInterval, calendarEventInterval } from '../calendar/time-interval.js';
import { CONVERSATION_LIMITS, queriesOf, discussionRecord } from '../state/conversation-records.js';
import { normalizeSeedPlanningFields } from '../seed-lite/index.js';
import { normalizeTodoNotes } from '../contract/todo-notes.js';
import { BUSINESS_MISSING_FIELDS } from '../business-scope/index.js';
import { projectReminderFacts } from './reply-reminders.js';
// 只接受普通对象，避免把数组当业务记录。
export function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
// 业务正文超限时拒绝投影，不截掉条件再交给模型。
export function text(value, limit = 2000) { if (typeof value !== 'string' || !value.trim() || value.length > limit)
    throw Error('invalid business text'); return value.trim(); }
// 模型只能请求最多31天的只读日期查询，不能夹带账户或执行字段。
export function readQuery(value) {
    if (!record(value))
        throw Error('invalid query');
    if (Object.keys(value).length === 1 && typeof value.date === 'string' && calendarDayInterval(value.date))
        return { date: value.date };
    if (Object.keys(value).length !== 1 || !record(value.range) || Object.keys(value.range).some(key => !['startDate', 'endDate'].includes(key)))
        throw Error('invalid query');
    const { startDate, endDate } = value.range;
    if (typeof startDate !== 'string' || typeof endDate !== 'string')
        throw Error('invalid range');
    const start = calendarDayInterval(startDate), end = calendarDayInterval(endDate);
    if (!start || !end || end.startMinute < start.startMinute || end.startMinute - start.startMinute > 30 * 1440)
        throw Error('invalid range');
    return { range: { startDate, endDate } };
}
// 查询是否与事件有明确交集；未提供结束时间时只按实际开始日期判断。
function intersects(event, query) {
    if (!event.start)
        return false;
    const interval = calendarEventInterval({ start: event.start, end: event.end });
    if (!interval)
        return false;
    const start = calendarDayInterval('date' in query ? query.date : query.range.startDate);
    const end = calendarDayInterval('date' in query ? query.date : query.range.endDate);
    return event.end ? interval.startMinute < end.endMinute && interval.endMinute > start.startMinute : interval.startMinute >= start.startMinute && interval.startMinute < end.endMinute;
}
// 只复制日程的业务字段；只有实际返回结束时间才计算时长。
function eventFact(value, ref) {
    if (!record(value))
        throw Error('invalid event');
    const result = { ref, title: text(value.title, 1000), start: text(value.start, 100) };
    if (!calendarEventInterval({ start: result.start }))
        throw Error('invalid start');
    if (value.end !== undefined) {
        result.end = text(value.end, 100);
        const interval = calendarEventInterval({ start: result.start, end: result.end });
        if (!interval)
            throw Error('invalid end');
        result.durationMinutes = interval.endMinute - interval.startMinute;
    }
    if (typeof value.location === 'string' && value.location.trim())
        result.location = text(value.location);
    if (typeof value.notes === 'string' && value.notes.length <= 2000)
        result.notes = value.notes;
    if (typeof value.busy === 'boolean')
        result.busy = value.busy;
    if (value.reminderMinutes !== undefined) {
        const minutes = Array.isArray(value.reminderMinutes) ? value.reminderMinutes : [value.reminderMinutes];
        if (minutes.some(item => !Number.isSafeInteger(item) || item < 0 || item > 20160))
            throw Error('invalid reminder minutes');
        result.reminderMinutes = Array.isArray(value.reminderMinutes) ? [...minutes] : value.reminderMinutes;
    }
    if (value.reminderAtStart !== undefined) {
        if (typeof value.reminderAtStart !== 'boolean')
            throw Error('invalid at start reminder');
        result.reminderAtStart = value.reminderAtStart;
    }
    return result;
}
// 部分写入或回读不符不能被简化为普通失败，更不能成为重新提交的理由。
export function outcome(operation) {
    if (typeof operation.ok !== 'boolean' || typeof operation.calendarChanged !== 'boolean')
        throw Error('invalid outcome');
    return { operationId: text(operation.id, 200), state: operation.ok ? 'succeeded' : operation.calendarChanged ? 'uncertain' : 'failed' };
}
// 草稿只提供真实缺项和业务字段，不携带模型问句或任意状态扩展。
function pendingFact(value, ref) {
    if (!record(value))
        throw Error('invalid pending');
    const draft = record(value.draft) ? value.draft : record(value.createDraft) ? value.createDraft : {};
    const uncertain = value.status === 'uncertain', expired = value.confirmationExpired === true;
    const result = { ref, status: uncertain ? 'uncertain' : expired ? 'expired' : 'unconfirmed', occupied: uncertain ? 'unknown' : false };
    for (const key of ['title', 'date', 'startTime', 'endTime', 'endDate', 'location'])
        if (typeof draft[key] === 'string' && draft[key].trim())
            result[key] = text(draft[key], key === 'title' ? 1000 : key === 'location' ? 2000 : 100);
    if (draft.durationMinutes !== undefined) {
        if (!validClarifyDuration(draft.durationMinutes))
            throw Error('invalid pending duration');
        result.durationMinutes = draft.durationMinutes;
    }
    if (Array.isArray(value.missing))
        result.missing = value.missing.filter((field) => typeof field === 'string' && BUSINESS_MISSING_FIELDS.includes(field));
    return result;
}
// 本轮查询与历史背景分开：历史原文可以解释指代，不能证明当前日历状态。
export function projectDialogueFacts(input) {
    const request = text(input.request), timezone = text(input.timezone, 100);
    new Intl.DateTimeFormat('zh-CN', { timeZone: timezone }).format();
    if (input.now !== undefined && !Number.isFinite(Date.parse(input.now)))
        throw Error('invalid now');
    const operations = input.operations.map((operation, index) => ({ ref: `operation:${index + 1}`, type: text(operation.type, 100), ...outcome(operation) }));
    if (new Set(operations.map(item => item.operationId)).size !== operations.length)
        throw Error('ambiguous operation');
    const byId = new Map();
    // 写入返回值比写前查询更新，同一事件只保留本轮最后的真实结果。
    for (const event of [...input.events, ...input.writes.flatMap(write => write.event ? [write.event] : [])]) {
        const id = text(event.id, 500), previous = byId.get(id);
        byId.set(id, eventFact(event, previous?.ref || `event:${byId.size + 1}`));
    }
    const queries = input.queries.map((query, index) => {
        const actual = readQuery(query.query);
        if (typeof query.ok !== 'boolean' || typeof query.complete !== 'boolean' || !['answer', 'validation', 'support'].includes(query.purpose) || !Number.isFinite(Date.parse(query.readAt)))
            throw Error('invalid coverage');
        if (!Array.isArray(query.eventIds) || new Set(query.eventIds).size !== query.eventIds.length)
            throw Error('ambiguous query events');
        const eventRefs = query.eventIds.flatMap(id => {
            const found = byId.get(id);
            if (!found) {
                if (query.purpose === 'answer')
                    throw Error('missing query event');
                return [];
            }
            if (!intersects(found, actual)) {
                if (query.purpose === 'answer')
                    throw Error('outside query range');
                return [];
            }
            return [found.ref];
        });
        return { ref: `query:${index + 1}`, query: actual, ok: query.ok, complete: query.ok && query.complete, readAt: query.readAt, purpose: query.purpose, ...(query.beforeWrite ? { beforeWrite: true } : {}), ...(query.window ? {window:query.window} : {}), eventRefs, eventCount: query.eventIds.length, eventRefsComplete: eventRefs.length === query.eventIds.length };
    });
    const writes = input.writes.map((write, index) => {
        if (!['create', 'update', 'delete'].includes(write.kind) || typeof write.ok !== 'boolean')
            throw Error('invalid write');
        const event = write.event ? byId.get(write.event.id) : undefined;
        const changedFields = write.ok && write.kind === 'update' && write.event && write.changedFields ? verifiedUpdateFields(write.changedFields, write.event) : undefined;
        return { ref: `write:${index + 1}`, kind: write.kind, ok: write.ok, ...(event ? { eventRef: event.ref } : {}), ...(changedFields ? { changedFields } : {}) };
    });
    const answerQueries = queries.filter(query => query.purpose === 'answer');
    const discussionMode = input.actionTypes.includes('conversation_reply');
    const inRequestedRange = (event) => discussionMode || !answerQueries.length || answerQueries.some(query => intersects(event, query.query));
    const todoIds = new Set();
    const todos = input.todos.filter(item => item.status !== 'shelved').flatMap((item, index) => {
        const id = text(item.seedId, 500);
        if (todoIds.has(id))
            throw Error('ambiguous todo');
        todoIds.add(id);
        const planning = normalizeSeedPlanningFields(item);
        const notes = normalizeTodoNotes(item);
        if (!notes)
            throw Error('invalid todo notes');
        const dates = [item.targetDate, planning.deadline, item.reminderAt?.slice(0, 10)].filter((value) => !!value);
        // 从真实日期与本轮查询重新计算，不信任输入上额外携带的延续标记。
        const carriedOver = answerQueries.some(query => {
            const startDate = 'date' in query.query ? query.query.date : query.query.range.startDate;
            return [item.targetDate, planning.deadline].some(date => date !== undefined && calendarDayInterval(date) !== null && date < startDate);
        });
        if (!carriedOver && dates.length && !dates.some(date => inRequestedRange({ start: date })))
            return [];
        return [{ ...planning, ...(notes.notes ? { notes: notes.notes } : {}), ref: `todo:${index + 1}`, title: text(item.title, 1000), ...(item.targetDate ? { targetDate: text(item.targetDate, 10) } : {}), ...(item.reminderAt ? { reminderAt: text(item.reminderAt, 100) } : {}), ...(carriedOver ? { carriedOver: true } : {}), occupied: false }];
    });
    const source = input.state.conversation_context;
    const pending = (source?.pending || []).map((value, index) => pendingFact(value, `pending:${index + 1}`));
    const current = input.state.pending_clarification;
    if (current) {
        const candidate = pendingFact(current, `pending:${pending.length + 1}`);
        if (!pending.some(item => item.title === candidate.title && item.date === candidate.date && item.startTime === candidate.startTime))
            pending.push(candidate);
    }
    const relevantPending = pending.filter(item => !item.date || inRequestedRange({ start: item.date }));
    const proposals = (input.state.pending_schedule?.options || []).flatMap(option => option.items.flatMap((item, index) => {
        const event = { title: item.title, start: `${item.date} ${item.startTime}`, ...(item.endTime ? { end: `${item.endDate || item.date} ${item.endTime}` } : {}), location: item.location };
        if (!inRequestedRange(event))
            return [];
        return [{ ...eventFact(event, `proposal:${option.optionNumber}:${index + 1}`), status: 'unconfirmed', occupied: false, optionNumber: option.optionNumber }];
    }));
    const savedPlan = input.state.pending_plan;
    let plan;
    if (savedPlan) {
        const now = input.now ? Date.parse(input.now) : Date.now(), expired = !Number.isFinite(savedPlan.expiresAt) || savedPlan.expiresAt < now;
        if (!['draft', 'executing', 'uncertain'].includes(savedPlan.status))
            throw Error('invalid plan');
        const reviewable = savedPlan.status === 'draft' && !expired;
        plan = { ref: 'plan:current', status: savedPlan.status, expired, occupied: savedPlan.status === 'draft' ? false : 'unknown', items: [], unscheduled: [] };
        if (reviewable) {
            plan.items = savedPlan.items.flatMap((item, index) => {
                const event = { title: item.title, start: `${item.date} ${item.startTime}`, end: `${item.endDate || item.date} ${item.endTime}`, location: item.location };
                return inRequestedRange(event) ? [eventFact(event, `plan-item:${index + 1}`)] : [];
            });
            plan.unscheduled = savedPlan.unscheduled.map(item => ({ title: text(item.title, 1000), reason: text(item.reason, 1000) }));
        }
    }
    const history = (source?.turns || []).slice(-12).map((turn, turnIndex) => {
        const projected = { ref: `history:${turnIndex + 1}`, text: text(turn.text), historical: true, currentOccupancy: 'unverified', authorityForWrites: false };
        const historicalFact = (event, ref) => ({ ...eventFact(event, ref), historical: true, currentOccupancy: 'unverified', authorityForWrites: false });
        if (turn.facts?.length)
            projected.facts = turn.facts.map((fact, index) => historicalFact(fact, `history-fact:${turnIndex + 1}:${index + 1}`));
        const changes = conversationChangesOf(turn.changes);
        if (turn.changes !== undefined && (!Array.isArray(turn.changes) || changes.length !== turn.changes.length))
            throw Error("incomplete historical changes");
        if (changes.length)
            projected.changes = changes.map((change, index) => ({ kind: change.kind, historical: true, ...(change.before ? { before: historicalFact(change.before, `history-change:${turnIndex + 1}:${index + 1}:before`) } : {}), ...(change.after ? { after: historicalFact(change.after, `history-change:${turnIndex + 1}:${index + 1}:after`) } : {}) }));
        if (turn.assistantText !== undefined)
            projected.assistantText = text(turn.assistantText, CONVERSATION_LIMITS.assistantChars);
        if (turn.queries !== undefined) {
            const queries = queriesOf(turn.queries);
            if (queries.length !== turn.queries.length)
                throw Error('incomplete historical queries');
            projected.queries = queries.map(query => ({ query: query.query, ok: query.ok, complete: query.complete, readAt: query.readAt, eventCount: query.eventIds.length, purpose: query.purpose, ...(query.beforeWrite ? { beforeWrite: true } : {}), historical: true }));
        }
        return projected;
    });
    const savedMemory = normalizePendingMemory(input.state.pending_memory);
    let memoryPreview;
    if (savedMemory) {
        const active = savedMemory.operation === 'revoke' ? input.secretaryContext?.confirmedMemory?.entries.find(entry => entry.id === savedMemory.entryId && entry.revision === savedMemory.expectedRevision) : undefined;
        const memory = normalizeBusinessMemory(savedMemory.operation === 'save' ? savedMemory.memory : active?.memory);
        memoryPreview = { ref: 'memory-preview:current', operation: savedMemory.operation, status: savedMemory.expiresAt <= Date.parse(input.now || new Date().toISOString()) ? 'expired' : 'unconfirmed', saved: false, contentAvailable: !!memory, ...(memory ? { memory, description: formatBusinessMemoryLabel(memory) } : {}) };
    }
    const savedDiscussion = discussionRecord(source?.discussion);
    const discussion = savedDiscussion ? { historical: true, activeEventIds: savedDiscussion.activeEventIds, ...(savedDiscussion.range ? { range: savedDiscussion.range } : {}), ...(savedDiscussion.queryOk !== undefined ? { queryOk: savedDiscussion.queryOk } : {}), ...(savedDiscussion.complete !== undefined ? { complete: savedDiscussion.complete } : {}), ...(savedDiscussion.readAt ? { readAt: savedDiscussion.readAt } : {}) } : undefined;
    const reminders = input.reminderCoverage ? projectReminderFacts(byId, { jobs: input.reminderJobs, coverage: input.reminderCoverage, readAt: input.reminderReadAt }) : undefined;
    const result = { request, timezone, ...(input.secretaryContext ? { secretaryContext: input.secretaryContext } : {}), ...(input.now ? { now: input.now } : {}), operations, events: [...byId.values()], writes, queries, ...(reminders ? { reminders } : {}), todos, pending: relevantPending, proposals, ...(plan ? { plan } : {}), ...(memoryPreview ? { memoryPreview } : {}), history, ...(discussion ? { discussion } : {}), contextPartial: source?.partial === true || (source?.turns.length || 0) > 12, todoCoverage: input.todoCoverage === 'complete' ? 'complete' : 'unavailable' };
    if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024)
        throw Error('reply context too large');
    return result;
}
// 回复投影重新核对字段和值，保留明确空串，拒绝来源没有返回的修改事实。
function verifiedUpdateFields(value, event) {
    if (!record(value) || Object.keys(value).some(key => !['title', 'location', 'notes', 'start', 'end'].includes(key)))
        throw Error('invalid changed fields');
    const result = {};
    for (const key of ['title', 'location', 'notes', 'start', 'end']) {
        if (value[key] === undefined)
            continue;
        if (typeof value[key] !== 'string' || value[key].length > 2000 || value[key] !== event[key])
            throw Error('unverified changed field');
        result[key] = value[key];
    }
    return result;
}
