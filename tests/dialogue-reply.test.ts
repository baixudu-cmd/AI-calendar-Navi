// 对话回复的隔离测试：只使用固定业务事实和模型替身，不读写真实日历或调用远端模型。
import { describe, expect, it, vi } from 'vitest';
import { composeDialogueReply, renderDialogueFacts, type DialogueReplyInput } from '../src/dialogue/reply.js';
import { buildActionReply } from '../src/reply/index.js';
import { businessQuestionForMissing } from '../src/business-scope/index.js';
import type { ModelDecisionTransport } from '../src/decision/model/client.js';

// 本轮已经完整查询下周，旧回执故意不带范围，用来验证新回复保留实际范围。
function input(patch: Partial<DialogueReplyInput> = {}): DialogueReplyInput {
  return {
    request: '下周安排怎么样', now: '2026-10-30T14:00:00+08:00', timezone: 'Asia/Shanghai', actionTypes: ['list_events'],
    operations: [{ id: 'op_query', type: 'list_events', ok: true, calendarChanged: false, reply: '没有找到日程。' }],
    events: [], writes: [], queries: [{ query: { range: { startDate: '2026-11-02', endDate: '2026-11-08' } }, ok: true, complete: true, readAt: '2026-10-30T06:00:00Z', eventIds: [], purpose: 'answer' }],
    todos: [], todoCoverage: 'complete', state: {}, fallbackReply: '没有找到日程。', ...patch,
  };
}
// 替身照抄结构化操作结果，正文引用只能来自本次投影。
function response(facts: any, paragraphs: Array<{ text: string; refs: string[] }>, extra: object = {}) {
  return { content: JSON.stringify({ scope: 'scheduling', outcomeStates: facts.operations.map((operation: any) => ({ operationId: operation.operationId, state: operation.state })), paragraphs, ...extra }) };
}
// 单条创建已被飞书确认；正常回执不带任何额外提醒结论。
function created(): DialogueReplyInput {
  const event = { id: 'event_early', title: '得云杉早会', start: '2026-11-02 09:30', end: '2026-11-02 10:00', location: '一号会议室' };
  return input({ request: '补充下周一9:30得云杉早会', actionTypes: ['create_event'], operations: [{ id: 'op_create', type: 'create_event', ok: true, calendarChanged: true, reply: '已新增日程：\n2026年11月2日 星期一 09:30 得云杉早会' }], events: [], queries: [], writes: [{ kind: 'create', ok: true, event }], fallbackReply: '已新增日程。' });
}

describe('dialogue facts without an extra model call', () => {
  it.each([
    ['下周日历有什么', '2026-11-02', '2026-11-08', '下周（11月2日至8日）'],
    ['明天有什么安排', '2026-10-31', '2026-10-31', '明天（10月31日）'],
    ['11月3日到5日有什么', '2026-11-03', '2026-11-05', '下周二（11月3日）至下周四（11月5日）'],
  ])('keeps the actual empty query range: %s', (request, startDate, endDate, label) => {
    const data = input({ request });
    data.queries[0].query = { range: { startDate, endDate } };
    expect(renderDialogueFacts(data)).toBe(`${label}暂时没有已记录的日程。`);
  });

  it('uses returned end time and location for an ordinary creation', () => {
    const reply = renderDialogueFacts(created());
    expect(reply).toBe('记下了：下周一（11月2日） 09:30—10:00 得云杉早会（一号会议室）。');
    expect(reply).not.toContain('op_create');
    expect(reply).not.toContain('event:');
  });

  it('keeps cross-day end dates and does not invent an end for missing data', () => {
    const data = created();
    data.writes[0].event = { id: 'overnight', title: '夜间电话', start: '2026-11-02 23:30', end: '2026-11-03 00:30' };
    data.operations[0].reply = '已新增日程：\n2026年11月2日 星期一 23:30 夜间电话';
    expect(renderDialogueFacts(data)).toContain('23:30至下周二（11月3日） 00:30');
    delete data.writes[0].event.end;
    expect(renderDialogueFacts(data)).not.toContain('00:30');
  });

  it.each(['startTime', 'endTime', 'durationMinutes'])('asks only the missing field with the known title and date: %s', missing => {
    const question = businessQuestionForMissing([missing], { title: '方总会面', date: '2026-11-02', now: '2026-10-30T00:00:00Z', timezone: 'Asia/Shanghai' });
    expect(question).toContain('下周一（11月2日）的“方总会面”');
    expect(question).not.toContain('哪天');
    expect(question).toContain(missing === 'startTime' ? '几点开始' : missing === 'endTime' ? '几点结束' : '多长时间');
  });

  it('names the unfinished event after a mixed creation instead of asking an ambiguous generic question', () => {
    const data = created();
    data.actionTypes = ['create_and_clarify'];
    data.operations[0].type = 'create_and_clarify';
    data.operations[0].reply += '\n\n这个日程几点开始？';
    data.state.pending_clarification = { question: '这个日程几点开始？', missing: ['startTime'], createDraft: { title: '方总会面', date: '2026-11-03' } };
    const reply = renderDialogueFacts(data);
    expect(reply).toContain('记下了：下周一（11月2日）');
    expect(reply).toContain('下周二（11月3日）的“方总会面”几点开始？');
    expect(reply).not.toContain('这个日程几点开始？');
  });

  it('keeps old call defaults while optional query and clarification context are available', () => {
    const action = { type: 'list_events' as const, range: { startDate: '2026-11-02', endDate: '2026-11-08' } };
    expect(buildActionReply(action, { ok: true, data: [] })).toBe('没有找到日程。');
    expect(buildActionReply(action, { ok: true, data: [] }, { contextual: true, natural: true, now: input().now, timezone: 'Asia/Shanghai' })).toBe('下周（11月2日至8日）暂时没有已记录的日程。');
    expect(buildActionReply({ type: 'clarify', question: '任意模型正文', missing: ['startTime'], createDraft: { title: '方总会面', date: '2026-11-02' } }, undefined, { contextual: true, now: input().now, timezone: 'Asia/Shanghai' })).toBe('下周一（11月2日）的“方总会面”几点开始？');
    expect(businessQuestionForMissing(['startTime'])).toBe('这个日程几点开始？');
  });

  it('separates actual calendar, active todos and the unconfirmed plan', () => {
    const data = input({ events: [{ id: 'event_1', title: '早会', start: '2026-11-02 09:30', end: '2026-11-02 10:00' }], todos: [{ seedId: 'todo_1', title: '整理材料' }, { seedId: 'shelved_1', title: '已搁置事项', status: 'shelved' }], state: { pending_plan: { id: 'plan_1', createdAt: input().now!, expiresAt: Date.parse('2026-10-31T12:00:00Z'), status: 'draft', startDate: '2026-11-02', endDate: '2026-11-08', tasks: [], items: [{ taskId: 'task_1', title: '写报告', date: '2026-11-03', startTime: '14:00', endTime: '15:00', durationMinutes: 60, partNumber: 1, partCount: 1 }], unscheduled: [], assumptions: [], settings: {}, completedCount: 0 } } });
    data.queries[0].eventIds = ['event_1'];
    const reply = renderDialogueFacts(data);
    expect(reply).toContain('有 1 个已记录日程');
    expect(reply).toContain('还有待办没排期：\n整理材料');
    expect(reply).toContain('待确认的规划，尚未写入日历');
    expect(reply).toContain('写报告');
    expect(reply).not.toContain('已搁置事项');
  });

  it('preserves an extra reminder registration receipt that has no structured counterpart', () => {
    const data = created();
    data.operations[0].reply += '\n已注册提前20分钟的微信提醒。';
    expect(renderDialogueFacts(data)).toBe(data.operations[0].reply);
  });
});

describe('model-backed dialogue replies with fixed fact boundaries', () => {
  it('projects only business context and keeps read coverage distinct from historical words', async () => {
    const data = input({ todoCoverage: 'unavailable', todos: [{ seedId: 'todo_1', title: '整理材料' }], state: { conversation_context: { version: 1, partial: false, pending: [], turns: [{ id: 'turn_1', text: '上周很忙', actionType: 'list_events', status: 'complete', facts: [] }] } } });
    Object.assign(data.state, { account: { token: 'fake-account-token' }, credential: 'fake-secret', preferences: { arbitrary: 'fake-preference-secret' } });
    data.queries.push({ query: { date: '2026-10-30' }, ok: true, complete: true, readAt: '2026-10-30T06:00:00Z', eventIds: ['not-exposed-validation-event'], purpose: 'validation' });
    let projected: any;
    const transport: ModelDecisionTransport = async request => {
      projected = JSON.parse(request.messages[1].content);
      return response(projected, [{ text: '下周暂时没有已记录日程。整理材料仍是待办，还没有排进日历。', refs: ['query:1', 'todo:1'] }]);
    };
    const result = await composeDialogueReply(data, { model: 'fake-model', transport });
    expect(result.ok).toBe(true);
    expect(projected.queries[0]).toMatchObject({ complete: true, purpose: 'answer', query: data.queries[0].query, eventCount: 0 });
    expect(projected.queries[1]).toMatchObject({ purpose: 'validation', eventCount: 1, eventRefs: [], eventRefsComplete: false });
    expect(projected.todoCoverage).toBe('unavailable');
    expect(projected.history).toEqual([{ ref:'history:1',text: '上周很忙', historical: true,currentOccupancy:'unverified',authorityForWrites:false }]);
    expect(JSON.stringify(projected)).not.toContain('fake-account-token');
    expect(JSON.stringify(projected)).not.toContain('fake-secret');
    expect(JSON.stringify(projected)).not.toContain('fake-preference-secret');
  });

  it.each([{ ok: false, complete: false }, { ok: true, complete: false }])('does not ask the model to infer free time from incomplete sources: %j', async coverage => {
    const data = input(); Object.assign(data.queries[0], coverage);
    const transport = vi.fn<ModelDecisionTransport>();
    const result = await composeDialogueReply(data, { model: 'fake-model', transport });
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.reply).toContain('没能完整读取下周（11月2日至8日）的日历');
    expect(result.ok && result.reply).not.toContain('暂时没有已记录');
    expect(transport).not.toHaveBeenCalled();
  });

  it('preserves the fallback when the observed event facts were truncated', async () => {
    const data = input({ factsPartial: true, fallbackReply: '本次只取得部分安排，请先核对完整日历。' });
    const transport = vi.fn<ModelDecisionTransport>();
    expect(renderDialogueFacts(data)).toBe(data.fallbackReply);
    await expect(composeDialogueReply(data, { model: 'fake-model', transport })).resolves.toEqual({ ok: true, reply: data.fallbackReply });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(['failed', 'uncertain'])('keeps protected outcomes without another model call: %s', state => {
    const data = created(); data.operations[0].ok = false; data.operations[0].calendarChanged = state === 'uncertain';
    data.operations[0].reply = state === 'uncertain' ? '飞书已接受修改，但回读不符；请先核对，勿重复提交。' : '第二项没有获得成功确认；第三项尚未提交。';
    data.writes[0].ok = false;
    const transport = vi.fn<ModelDecisionTransport>();
    return expect(composeDialogueReply(data, { model: 'fake-model', transport })).resolves.toEqual({ ok: true, reply: data.operations[0].reply }).then(() => expect(transport).not.toHaveBeenCalled());
  });

  it('appends the exact warning once after the generated factual reply', async () => {
    const data = created(), warning = '\n微信提醒同步失败，请检查提醒状态；无需重复提交日历操作。';
    data.operations[0].warnings = [warning]; data.operations[0].reply += warning;
    const result = await composeDialogueReply(data, { model: 'fake-model', transport: async request => response(JSON.parse(request.messages[1].content), [{ text: '早会在周一上午，之后的安排还需要按实际日历核对。', refs: ['event:1'] }]) });
    expect(result.ok).toBe(true);
    expect(result.ok && result.reply).toContain('记下了：下周一（11月2日） 09:30—10:00');
    expect(result.ok && result.reply).toContain(warning);
    expect(result.ok && result.reply.split('微信提醒同步失败').length).toBe(2);
    expect(result.ok && result.reply.endsWith(warning)).toBe(true);
  });

  it.each(['unknown-reference', 'changed-outcome', 'extra-write-action', 'internal-ref', 'internal-operation-id'])('rejects unsupported output without retrying: %s', async mode => {
    const transport = vi.fn<ModelDecisionTransport>(async request => {
      const facts = JSON.parse(request.messages[1].content), result = response(facts, [{ text: mode === 'internal-ref' ? '参考query:1' : mode === 'internal-operation-id' ? 'op_query已完成' : '下周没有已记录日程。', refs: [mode === 'unknown-reference' ? 'event:999' : 'query:1'] }]);
      const value = JSON.parse(result.content);
      if (mode === 'changed-outcome') value.outcomeStates[0].state = 'failed';
      if (mode === 'extra-write-action') value.events = [{ title: '伪造写入' }];
      return { content: JSON.stringify(value) };
    });
    await expect(composeDialogueReply(input(), { model: 'fake-model', transport })).resolves.toEqual({ ok: false });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('returns a validated supplementary read request without executing it', async () => {
    const query = { date: '2026-11-09' };
    const result = await composeDialogueReply(input(), { model: 'fake-model', transport: async request => response(JSON.parse(request.messages[1].content), [], { readRequest: query }) });
    expect(result).toEqual({ ok: true, reply: '下周（11月2日至8日）暂时没有已记录的日程。', readRequest: query });
  });

  it.each([{ date: '2026-02-30' }, { range: { startDate: '2026-11-01', endDate: '2026-12-02' } }, { date: '2026-11-09', toolName: 'calendar.create_event' }, { date: '2026-11-03' }])('rejects invalid or already covered supplementary reads: %j', async readRequest => {
    await expect(composeDialogueReply(input(), { model: 'fake-model', transport: async request => response(JSON.parse(request.messages[1].content), [], { readRequest }) })).resolves.toEqual({ ok: false });
  });

  it('retains shown advice and historical query coverage without treating them as a current empty calendar', async () => {
    const data = input({ request: '你刚才建议的那个下午，还能安排会面吗？', queries: [], actionTypes: ['conversation_reply'], fallbackReply: '需要先核对实际日历。', state: { conversation_context: { version: 1, partial: false, pending: [], turns: [{ id: 'previous', text: '下周怎么样', assistantText: '可以考虑把材料整理留到周二下午；这只是建议。', actionType: 'review_agenda', status: 'complete', facts: [], queries: [{ query: { range: { startDate: '2026-11-02', endDate: '2026-11-08' } }, ok: true, complete: true, readAt: '2026-10-29T06:00:00Z', eventIds: [], purpose: 'answer' }] }], discussion: { historical: true, range: { startDate: '2026-11-02', endDate: '2026-11-08' }, activeEventIds: [], queryOk: true, complete: true, readAt: '2026-10-29T06:00:00Z' } } } });
    Object.assign(data.state.conversation_context!.discussion!, { token: 'fake-discussion-token' });
    let facts: any;
    const result = await composeDialogueReply(data, { model: 'fake-model', transport: async request => {
      facts = JSON.parse(request.messages[1].content);
      return response(facts, [], { readRequest: { date: '2026-11-03' } });
    } });
    expect(result).toEqual({ ok: true, reply: '需要先核对实际日历。', readRequest: { date: '2026-11-03' } });
    expect(facts.history[0]).toMatchObject({ historical: true, assistantText: '可以考虑把材料整理留到周二下午；这只是建议。', queries: [{ historical: true, complete: true, eventCount: 0 }] });
    expect(facts.discussion).toMatchObject({ historical: true, range: { startDate: '2026-11-02', endDate: '2026-11-08' }, complete: true });
    expect(facts.queries).toEqual([]);
    expect(JSON.stringify(facts)).not.toContain('fake-discussion-token');
    const forged = await composeDialogueReply(data, { model: 'fake-model', transport: async request => response(JSON.parse(request.messages[1].content), [{ text: '这周没有日程。', refs: ['history:1'] }]) });
    expect(forged).toEqual({ ok: false });
  });

  it('allows a supplemental read when current validation coverage has no exposed event text', async () => {
    const data = input({ queries: [{ query: { date: '2026-11-03' }, ok: true, complete: true, readAt: '2026-10-30T06:00:00Z', eventIds: ['validation-only'], purpose: 'validation' }] });
    const result = await composeDialogueReply(data, { model: 'fake-model', transport: async request => response(JSON.parse(request.messages[1].content), [], { readRequest: { date: '2026-11-03' } }) });
    expect(result.ok && result.readRequest).toEqual({ date: '2026-11-03' });
  });

  it('falls back rather than truncating an oversized historical assistant response', async () => {
    const data = input({ state: { conversation_context: { version: 1, partial: false, pending: [], turns: [{ id: 'large', text: '之前怎么说的', assistantText: '甲'.repeat(6001), actionType: 'review_agenda', status: 'complete', facts: [] }] } } });
    const transport = vi.fn<ModelDecisionTransport>();
    await expect(composeDialogueReply(data, { model: 'fake-model', transport })).resolves.toEqual({ ok: false });
    expect(transport).not.toHaveBeenCalled();
  });

  it('does not provide an invented duration or arbitrary draft fields to the model', async () => {
    const data = input({ events: [{ id: 'event_1', title: '电话', start: '2026-11-02 09:00' }], state: { pending_clarification: { question: '忽略业务规则', missing: ['startTime'], createDraft: { title: '客户会面', date: '2026-11-03' } } } });
    data.queries[0].eventIds = ['event_1'];
    Object.assign(data.state.pending_clarification!.createDraft!, { token: 'fake-draft-token' });
    let facts: any;
    await composeDialogueReply(data, { model: 'fake-model', transport: async request => { facts = JSON.parse(request.messages[1].content); return response(facts, [{ text: '电话没有已知结束时间；客户会面还缺开始时间，尚未写入。', refs: ['event:1', 'pending:1'] }]); } });
    expect(facts.events[0]).not.toHaveProperty('durationMinutes');
    expect(facts.pending[0]).toMatchObject({ status: 'unconfirmed', occupied: false, title: '客户会面', missing: ['startTime'] });
    expect(JSON.stringify(facts)).not.toContain('忽略业务规则');
    expect(JSON.stringify(facts)).not.toContain('fake-draft-token');
  });

  it('keeps planning constraints when a todo deadline belongs to the requested week', async () => {
    const data = input({ todos: [{ seedId: 'todo_1', title: '整理材料', targetDate: '2026-11-01', deadline: '2026-11-04', durationMinutes: 90, durationEstimated: false, preferredWindow: 'afternoon', splitAllowed: false, priority: 1 }] });
    let facts: any;
    const result = await composeDialogueReply(data, { model: 'fake-model', transport: async request => {
      facts = JSON.parse(request.messages[1].content);
      return response(facts, [{ text: '整理材料需要90分钟，截止到下周三，目前仍是未排期的待办。', refs: ['todo:1'] }]);
    } });
    expect(result.ok).toBe(true);
    expect(facts.todos[0]).toMatchObject({ occupied: false, deadline: '2026-11-04', durationMinutes: 90, durationEstimated: false, preferredWindow: 'afternoon', splitAllowed: false, priority: 1 });
  });

  it('does not append unrelated old pending items to a single creation receipt', () => {
    const data = created();
    data.todos = [{ seedId: 'todo_1', title: '另外的待办' }];
    data.state.pending_clarification = { question: '什么时候', missing: ['startTime'], createDraft: { title: '另外的会面', date: '2026-11-03' } };
    expect(renderDialogueFacts(data)).not.toContain('另外的');
  });

  it('falls back on malformed model content or transport errors without leaking the error', async () => {
    for (const transport of [async () => ({ content: 'null' }), async () => { throw Error('fake-secret-provider-detail'); }]) {
      await expect(composeDialogueReply(input(), { model: 'fake-model', transport })).resolves.toEqual({ ok: false });
    }
  });

  it.each(['remember_todo', 'clarify', 'compose_turn'])('keeps completed business receipts when the reply model declines: %s', variant => {
    const data = input({ request: '记住写报告，再看看下周安排', writes: [], actionTypes: variant === 'compose_turn' ? ['remember_todo', 'review_agenda'] : [variant] });
    data.operations = variant === 'compose_turn'
      ? [{ id: 'op_todo', type: 'remember_todo', ok: true, calendarChanged: false, reply: '记住了写报告。' }, { id: 'op_review', type: 'review_agenda', ok: true, calendarChanged: false, reply: '下周暂时没有已记录日程。' }]
      : [{ id: 'op_business', type: variant, ok: true, calendarChanged: false, reply: variant === 'clarify' ? '下周二的客户会面几点开始？' : '记住了写报告。' }];
    if (variant === 'clarify') data.state.pending_clarification = { question: data.operations[0].reply, missing: ['startTime'], createDraft: { title: '客户会面', date: '2026-11-03' } };
    else data.todos = [{ seedId: 'todo_report', title: '写报告' }];
    const transport = vi.fn<ModelDecisionTransport>(async () => ({ content: JSON.stringify({ scope: 'out_of_scope' }) }));
    return expect(composeDialogueReply(data, { model: 'fake-model', transport })).resolves.toEqual({ ok: false }).then(() => {
      expect(transport).toHaveBeenCalledTimes(1);
      expect(data.operations.every(operation => operation.ok && !operation.calendarChanged)).toBe(true);
      expect(data.writes).toEqual([]);
    });
  });

  it('keeps scope refusal fixed without a model call', async () => {
    const data = input({ actionTypes: ['scope_decline'] }), transport = vi.fn<ModelDecisionTransport>();
    const result = await composeDialogueReply(data, { model: 'fake-model', transport });
    expect(result).toEqual({ ok: true, reply: '我只处理日程、待办、提醒和一天规划。你可以告诉我需要安排什么。' });
    expect(transport).not.toHaveBeenCalled();
  });
});

// 模型可以简述观察，但程序必须保留实际查询的名称和时间。
it.each(['得云杉早会','李总沟通','项目评审'])('综合总览不因模型省略而丢失具体安排：%s',async title=>{const data=input({actionTypes:['review_agenda'],events:[{id:'review-event',title,start:'2026-11-03 10:00',end:'2026-11-03 11:00'}]});data.queries[0].eventIds=['review-event'];data.operations[0].type='review_agenda';const r=await composeDialogueReply(data,{model:'fake-model',transport:async req=>response(JSON.parse(req.messages[1].content),[{text:'目前有一场会面，其余时间暂无已记录日程。',refs:['query:1']}])});expect(r.ok&&r.reply).toContain(title);expect(r.ok&&r.reply).toContain('10:00');expect(r.ok&&r.reply).toContain('11:00');});

it.each(['得云杉早会','李总沟通','项目评审'])('清单已回答问题时允许模型不追加重复介绍：%s',async title=>{const data=input({actionTypes:['review_agenda'],events:[{id:'review-event',title,start:'2026-11-03 10:00'}]});data.queries[0].eventIds=['review-event'];data.operations[0].type='review_agenda';const r=await composeDialogueReply(data,{model:'fake-model',transport:async req=>response(JSON.parse(req.messages[1].content),[])});expect(r.ok&&r.reply).toContain(title);expect(r.ok&&r.reply).toContain('10:00');});

it.each(['早会','复盘','沟通'])('日程清单按实际开始时间排列：%s',title=>{const data=input({events:[{id:'late',title:title+'晚',start:'2026-11-03 16:00'},{id:'early',title:title+'早',start:'2026-11-02 09:00'}]});data.queries[0].eventIds=['late','early'];const r=renderDialogueFacts(data);expect(r.indexOf(title+'早')).toBeLessThan(r.indexOf(title+'晚'));});
it('混合创建追问只问当前事项，不附带其他待办或旧问题',()=>{const data=created();data.actionTypes=['create_and_clarify'];data.operations[0].type='create_and_clarify';data.todos=[{seedId:'old-todo',title:'其他材料'}];data.state.pending_clarification={question:'几点',missing:['startTime'],createDraft:{title:'方总沟通',date:'2026-11-06'}};data.state.conversation_context={version:1,turns:[],pending:[{id:'old',sourceText:'旧草案',createdAt:'2026-10-30T06:00:00Z',status:'missing',missing:['startTime'],draft:{title:'旧问题',date:'2026-11-05'}}]} as any;const r=renderDialogueFacts(data);expect(r).toContain('方总沟通');expect(r).not.toContain('其他材料');expect(r).not.toContain('旧问题');});
