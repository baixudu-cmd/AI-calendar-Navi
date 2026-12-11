// 检查同工作区跨Focus续接事实、草案与追问；全部使用内存业务数据，不接触真实模型或日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createChatHistory } from './history.mjs';

const EVENT = { id: 'event-public', calendarId: 'calendar-public', title: '陈先生 · 海岸资本', start: '2099-10-29T14:00:00', end: '2099-10-29T15:00:00', timezone: 'Asia/Shanghai', location: '上海市世纪大道100号12层1208室' };
// 每个测试使用独立临时目录，测试结束后保留文件，不执行删除。
async function fixture(timezone = 'Asia/Shanghai') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'navi-active-context-'));
  const state = {}, receipts = new Map();
  const history = createChatHistory({ state, directory, timezone, save: async () => {} });
  return { history, state, directory, timezone, receipts, store: { get: async id => receipts.get(id) } };
}
// 复用业务完成路径生成同步记录，避免测试直接伪造已完成消息的结构。
async function complete(f, id, focus, userText, result = {}) {
  const started = await f.history.begin({ messageId: id, focus, text: userText });
  return f.history.complete(started, { ok: true, reply: '供用户显示的业务回复', ...result });
}
// 查询事实包含来源的完整性标记，不能把部分查询描述为完整日历。
function facts(events = [EVENT]) { return { kind: 'calendar', range: { startDate: '2099-10-29', endDate: '2099-10-30' }, timezone: 'Asia/Shanghai', events, complete: false, failedSources: 1 }; }
// 签名在显示历史中保留，模型上下文只能获取不含凭据的业务投影。
function eventDraft(id = 'plan-one') { return { kind: 'event', token: 'signed-confirmation-token', draft: { planId: id, kind: 'event', calendarId: 'calendar-public', expiresAt: Date.now() + 60000, event: { ...EVENT, notes: '保留联系人与原地址', reminderMinutes: [15], accessToken: 'private-event-token' }, innerToken: 'private-inner-token' } }; }

test('日历查询事实与待办跨Focus共享，显示历史继续保留原回复', async () => {
  const f = await fixture();
  const response = await complete(f, 'query-one', 'general', '查明天下午的安排', { facts: { ...facts(), sourceErrors: [{ url: 'https://private.example/secret' }], token: 'query-private-token' } });
  await complete(f, 'todo-one', 'todo', '准备海岸资本会议材料', { todos: [{ id: 'todo-public', title: '准备海岸资本会议材料', priority: 1, groupId: 'inbox', status: 'active', password: 'todo-secret' }] });
  const context = await f.history.activeContext(f.store);
  assert.deepEqual(context.messages.filter(x => x.role === 'user').map(x => x.focus), ['general', 'todo']);
  const query = context.messages.find(x => x.id === 'reply:query-one'); assert.equal(query.facts.events[0].title, EVENT.title); assert.equal(query.facts.events[0].start, EVENT.start); assert.equal(query.facts.events[0].location, EVENT.location); assert.equal(query.facts.complete, false); assert.equal(query.facts.failedSources, 1); assert.equal(query.text, undefined);
  assert.equal(context.messages.find(x => x.id === 'reply:todo-one').todos[0].title, '准备海岸资本会议材料'); assert.equal(context.contextPartial, false);
  assert.equal(response.assistantMessage.text, '供用户显示的业务回复'); assert.equal(response.assistantMessage.facts.events[0].start, query.facts.events[0].start); assert.equal(query.facts.events[0].durationMinutes, 60);
  const output = JSON.stringify(context); for (const secret of ['query-private-token', 'todo-secret', 'https://private.example/secret', '供用户显示的业务回复']) assert(!output.includes(secret));
});

test('草案状态实时读取回执，未确认与已写入不能混淆且不带token', async () => {
  const f = await fixture(); const draft = eventDraft(); await complete(f, 'draft-one', 'calendar', '明天14点见陈先生', { drafts: [draft] });
  let context = await f.history.activeContext(f.store); assert.equal(context.drafts[0].status, 'draft'); assert.equal(context.drafts[0].id, 'plan-one'); assert.equal(context.drafts[0].event.location, EVENT.location);
  assert.deepEqual(context.drafts[0].event.reminderMinutes, [15]);
  for (const status of ['complete', 'superseded', 'processing', 'partial', 'uncertain']) {
    f.receipts.set('plan-one', { status, token: 'receipt-secret', url: 'https://private.example/provider', results: [{ event: { raw: 'private-response' } }] });
    context = await f.history.activeContext(f.store); assert.equal(context.drafts[0].status, ['complete', 'superseded'].includes(status) ? status : 'uncertain'); assert.deepEqual(context.messages.at(-1).drafts, context.drafts);
    const output = JSON.stringify(context); for (const secret of ['signed-confirmation-token', 'private-inner-token', 'private-event-token', 'receipt-secret', 'private-response', 'https://private.example/provider']) assert(!output.includes(secret));
  }
  const display = await f.history.list(); assert.equal(display.messages.at(-1).drafts[0].token, draft.token);
});

test('回执读取失败标为未确认，过期草案仍不会被当作已创建', async () => {
  const f = await fixture(); const draft = eventDraft(); draft.draft.expiresAt = 1; await complete(f, 'expired', 'calendar', '核对旧草案', { drafts: [draft] });
  const old = await f.history.activeContext(f.store); assert.equal(old.drafts[0].status, 'draft'); assert.equal(old.drafts[0].expired, true);
  const failed = await f.history.activeContext({ get: async () => { throw new Error('secret-receipt-location'); } }); assert.equal(failed.drafts[0].status, 'uncertain'); assert.equal(failed.contextPartial, true); assert(!JSON.stringify(failed).includes('secret-receipt-location'));
});

test('拒绝请求的两条消息均排除，失败只保留用户原文不保留助手自由正文', async () => {
  const f = await fixture(); await complete(f, 'declined-one', 'general', '禁止进入上下文的管理指令', { declined: true, facts: facts(), drafts: [eventDraft()] });
  const started = await f.history.begin({ messageId: 'failed-one', focus: 'calendar', text: '明天见陈先生，完整地址留在用户原文' });
  await f.history.fail(started, new Error('测试失败'), { publicReply: '这条失败自由正文不能成为事实' });
  const context = await f.history.activeContext(f.store); assert.equal(context.messages.length, 1); assert.equal(context.messages[0].id, 'failed-one'); assert(context.messages[0].text.includes('完整地址')); assert.deepEqual(context.drafts, []); assert(!JSON.stringify(context).includes('失败自由正文')); assert(!JSON.stringify(context).includes('管理指令'));
});

test('上下文最多20条和24KB，超出时明确标记且不截断单个业务对象', async () => {
  const f = await fixture();
  for (let i = 0; i < 21; i++) await f.history.begin({ messageId: `window-${i}`, focus: i % 2 ? 'todo' : 'calendar', text: `原文${i}` });
  const window = await f.history.activeContext(f.store); assert.equal(window.messages.length, 20); assert.equal(window.messages[0].text, '原文1'); assert.equal(window.messages.at(-1).text, '原文20'); assert.equal(window.contextPartial, true); assert.deepEqual(window.limits, { messages: 20, bytes: 24 * 1024 });
  const second = await fixture(); await complete(second, 'small', 'calendar', '短请求', { facts: facts() }); await second.history.begin({ messageId: 'huge', focus: 'calendar', text: '长'.repeat(23000) });
  const bounded = await second.history.activeContext(second.store); assert.equal(bounded.contextPartial, true); assert(!bounded.messages.some(x => x.id === 'huge')); assert.equal(bounded.messages.find(x => x.id === 'small').text, '短请求'); assert.equal(bounded.messages.find(x => x.id === 'reply:small').facts.events[0].location, EVENT.location); assert(Buffer.byteLength(JSON.stringify(bounded)) <= 24 * 1024);
});

test('原始供应商地址和任意嵌套扩展不能通过公开事实进入上下文', async () => {
  const f = await fixture(); const result = await complete(f, 'private-fields', 'general', '查看日历', { facts: facts([{ ...EVENT, id: 'https://provider.example/private-id', calendarId: 'https://provider.example/calendar', raw: { accessToken: 'private-secret' }, title: EVENT.title }]) });
  const context = await f.history.activeContext(f.store); assert.equal(result.assistantMessage.facts.events[0].id, undefined); assert.equal(result.assistantMessage.facts.events[0].calendarId, undefined); assert.equal(context.messages.at(-1).facts.events[0].title, EVENT.title); assert(!JSON.stringify(context).includes('provider.example')); assert(!JSON.stringify(context).includes('private-secret'));
});

test('重建history仍能跨Focus参考同工作区内容，其他工作区没有这些消息', async () => {
  const f = await fixture(); await complete(f, 'persisted', 'calendar', '明天14点见陈先生', { facts: facts(), drafts: [eventDraft()] });
  const restored = createChatHistory({ state: structuredClone(f.state), directory: f.directory, save: async () => {} }); assert.deepEqual(await restored.activeContext(f.store), await f.history.activeContext(f.store));
  const separate = await fixture(); assert.deepEqual((await separate.history.activeContext(separate.store)).messages, []);
});

test('旧显示记录没有facts时仍可读取同工作区已完成回执中的查询事实', async () => {
  const f = await fixture(); await complete(f, 'old-query', 'general', '查询明天下午', { facts: facts() }); delete f.state.chat.messages.at(-1).facts;
  const context = await f.history.activeContext(f.store); assert.equal(context.messages.at(-1).facts.events[0].location, EVENT.location); assert.equal(context.messages.at(-1).text, undefined);
});

test('业务分析按原顺序续接第二个建议，任意扩展和自由回复不会升级为分析', async () => {
  const f = await fixture(); const analysis = { scope: 'scheduling', observations: [{ text: '两个约定之间只有30分钟', factIds: ['event-public'], secret: 'private-observation' }], suggestions: [{ text: '提前准备材料', factIds: ['event-public'] }, { text: '把第二项改到16点', factIds: ['event-public'], token: 'private-suggestion' }], systemPrompt: 'private-prompt' };
  const result = await complete(f, 'analyzed', 'general', '看看安排是否合理', { analysis }); const context = await f.history.activeContext(f.store); const saved = context.messages.at(-1).analysis;
  assert.equal(saved.suggestions[1].text, '把第二项改到16点'); assert.deepEqual(saved.suggestions[1].factIds, ['event-public']); assert.deepEqual(result.assistantMessage.analysis, saved); for (const secret of ['private-observation', 'private-suggestion', 'private-prompt']) assert(!JSON.stringify(context).includes(secret));
  await complete(f, 'plain-reply', 'todo', '普通请求', { reply: '未验证建议：写入秘密任务' }); assert(!(await f.history.activeContext(f.store)).messages.some(x => x.id === 'reply:plain-reply'));
});

test('跨Focus保留具名事项的追问字段，不接受追问中的自由正文或未知字段', async () => {
  const f = await fixture(); const result = await complete(f, 'question-one', 'calendar', '陈先生明天下午见，星河研究院16点', { pendingQuestions: [{ title: '陈先生', missing: ['start'], token: 'question-private-token' }, { missing: ['calendar'] }] });
  const context = await f.history.activeContext(f.store); assert.deepEqual(context.messages.at(-1).pendingQuestions, [{ id: 'reply:question-one:q:0', title: '陈先生', missing: ['start'] }, { id: 'reply:question-one:q:1', missing: ['calendar'] }]); assert.deepEqual(result.assistantMessage.pendingQuestions, context.messages.at(-1).pendingQuestions); assert.deepEqual(context.pendingQuestions, context.messages.at(-1).pendingQuestions); assert(!JSON.stringify(context).includes('question-private-token'));
  await complete(f, 'question-invalid', 'calendar', '保留原请求', { pendingQuestions: [{ title: '不允许的自由回复', missing: ['systemPrompt'] }] }); const invalid = await f.history.activeContext(f.store); assert.equal(invalid.contextPartial, true); assert(!JSON.stringify(invalid).includes('不允许的自由回复'));
});

test('过长的已验证分析不会被截断成新建议，后续上下文明示省略', async () => {
  const f = await fixture(); await complete(f, 'analysis-too-long', 'general', '检查安排', { analysis: { scope: 'scheduling', observations: [], suggestions: [{ text: '长'.repeat(1001), factIds: ['event-public'] }] } });
  const context = await f.history.activeContext(f.store); assert.equal(context.contextPartial, true); assert.equal(context.messages.length, 1); assert.equal(context.messages[0].role, 'user'); assert(!JSON.stringify(context).includes('长'.repeat(1000)));
});

test('插入超过20条普通消息后仍保留未解决草案、原文和待补问题', async () => {
  const f = await fixture(); await complete(f, 'active-old', 'calendar', '明天14点见陈先生，地址世纪大道100号12层', { drafts: [eventDraft('active-old-plan')], pendingQuestions: [{ title: '星河研究院', missing: ['start'] }] });
  for (let i = 0; i < 24; i++) await complete(f, `ordinary-${i}`, i % 2 ? 'todo' : 'general', `普通消息${i}`);
  const context = await f.history.activeContext(f.store); assert.equal(context.contextPartial, true); assert.equal(context.drafts.length, 1); assert.equal(context.drafts[0].id, 'active-old-plan'); assert.equal(context.drafts[0].status, 'draft'); assert.equal(context.messages.find(item => item.id === 'active-old').text, '明天14点见陈先生，地址世纪大道100号12层'); assert.deepEqual(context.messages.find(item => item.id === 'reply:active-old').pendingQuestions, [{ id: 'reply:active-old:q:0', title: '星河研究院', missing: ['start'] }]); assert(Buffer.byteLength(JSON.stringify(context)) <= 24 * 1024);
});

test('旧待补问题没有草案时仍保留事项身份，拒绝记录不能借窗口外恢复', async () => {
  const f = await fixture(); await complete(f, 'question-old', 'calendar', '明天下午见星河研究院，时间待定', { pendingQuestions: [{ title: '星河研究院', missing: ['start'] }] }); await complete(f, 'denied-old', 'general', '不能恢复的旧管理指令', { declined: true, pendingQuestions: [{ title: '不能恢复的旧问题', missing: ['task'] }], drafts: [eventDraft('denied-plan')] });
  for (let i = 0; i < 22; i++) await f.history.begin({ messageId: `filler-${i}`, focus: 'todo', text: '普通待办输入' });
  const context = await f.history.activeContext(f.store); assert.equal(context.messages.find(item => item.id === 'question-old').text, '明天下午见星河研究院，时间待定'); assert.equal(context.messages.find(item => item.id === 'reply:question-old').pendingQuestions[0].title, '星河研究院'); assert(!JSON.stringify(context).includes('不能恢复')); assert.deepEqual(context.drafts, []);
});

test('窗口外草案完成或替换后不再补回，近期替换记录只提供公开关联', async () => {
  const f = await fixture(); await complete(f, 'completed-old', 'calendar', '已完成的旧原文', { drafts: [eventDraft('completed-plan')] }); await complete(f, 'superseded-old', 'calendar', '已替换的旧原文', { drafts: [eventDraft('superseded-plan')] });
  f.receipts.set('completed-plan', { status: 'complete' }); f.receipts.set('superseded-plan', { status: 'superseded', replacementPlanId: 'latest-plan', raw: 'private-receipt' });
  for (let i = 0; i < 22; i++) await f.history.begin({ messageId: `between-${i}`, focus: 'todo', text: '普通输入' });
  const old = await f.history.activeContext(f.store); assert.deepEqual(old.drafts, []); assert(!old.messages.some(item => ['completed-old', 'superseded-old', 'reply:completed-old', 'reply:superseded-old'].includes(item.id)));
  await complete(f, 'recent-version', 'calendar', '刚替换的方案', { drafts: [eventDraft('superseded-plan')] }); const recent = await f.history.activeContext(f.store); assert.equal(recent.drafts[0].status, 'superseded'); assert.equal(recent.drafts[0].replacementId, 'latest-plan'); assert(!JSON.stringify(recent).includes('private-receipt'));
});

test('重复读取和重启从现有记录恢复活动对象，消息编号与草案均不重复', async () => {
  const f = await fixture(); await complete(f, 'stable-old', 'calendar', '待继续讨论的原始约定', { drafts: [eventDraft('stable-plan')] });
  for (let i = 0; i < 21; i++) await complete(f, `stable-filler-${i}`, 'general', '普通咨询');
  let reads = 0; const store = { get: async id => { reads++; return f.receipts.get(id); } };
  const first = await f.history.activeContext(store); assert.equal(reads, 1); const second = await f.history.activeContext(store); assert.equal(reads, 2); assert.deepEqual(second, first); assert.equal(new Set(first.messages.map(item => item.id)).size, first.messages.length); assert.equal(first.drafts.filter(item => item.id === 'stable-plan').length, 1);
  const restored = createChatHistory({ state: structuredClone(f.state), directory: f.directory, save: async () => {} }); assert.deepEqual(await restored.activeContext(store), first); assert.equal((await restored.previous('stable-old')).duplicate, true); assert.deepEqual(await restored.activeContext(store), first);
});

test('过期和未知结果可在窗口外作为待核对事实保留，超预算不伪装完整', async () => {
  const f = await fixture(); const expired = eventDraft('expired-old-plan'); expired.draft.expiresAt = 1; await complete(f, 'expired-old', 'calendar', '过期草案的原始要求', { drafts: [expired] }); await complete(f, 'uncertain-old', 'calendar', '结果待核对的原始要求', { drafts: [eventDraft('uncertain-old-plan')] }); f.receipts.set('uncertain-old-plan', { status: 'processing' });
  for (let i = 0; i < 21; i++) await f.history.begin({ messageId: `expired-filler-${i}`, focus: 'todo', text: '普通输入' });
  const context = await f.history.activeContext(f.store); assert.equal(context.drafts.find(item => item.id === 'expired-old-plan').expired, true); assert.equal(context.drafts.find(item => item.id === 'expired-old-plan').status, 'draft'); assert.equal(context.drafts.find(item => item.id === 'uncertain-old-plan').status, 'uncertain');
  const huge = await fixture(); await complete(huge, 'huge-active', 'calendar', '很长的原文'.repeat(4000), { drafts: [eventDraft('huge-plan')] }); for (let i = 0; i < 21; i++) await huge.history.begin({ messageId: `huge-filler-${i}`, focus: 'todo', text: '普通输入' });
  const bounded = await huge.history.activeContext(huge.store); assert.equal(bounded.contextPartial, true); assert(!bounded.messages.some(item => item.id === 'reply:huge-active')); assert(!bounded.drafts.some(item => item.id === 'huge-plan')); assert(Buffer.byteLength(JSON.stringify(bounded)) <= 24 * 1024);
});

test('待补问题使用稳定编号，补全或取消后从近期和窗口外上下文同时移除', async () => {
  const f = await fixture(); const result = await complete(f, 'needs-details', 'calendar', '两个约定还缺具体时间', { pendingQuestions: [{ title: '陈先生', missing: ['start'] }, { title: '星河研究院', missing: ['date', 'start'] }] });
  const before = await f.history.activeContext(f.store); const ids = before.pendingQuestions.map(question => question.id); assert.deepEqual(ids, ['reply:needs-details:q:0', 'reply:needs-details:q:1']); assert.deepEqual(result.assistantMessage.pendingQuestions.map(question => question.id), ids);
  await complete(f, 'details-completed', 'calendar', '陈先生14点，另一个取消', { resolvedQuestionIds: ids }); const recent = await f.history.activeContext(f.store); assert.deepEqual(recent.pendingQuestions, []); assert(!recent.messages.some(message => message.pendingQuestions?.length));
  for (let i = 0; i < 23; i++) await complete(f, `resolved-filler-${i}`, 'general', '普通咨询');
  const later = await f.history.activeContext(f.store); assert.deepEqual(later.pendingQuestions, []); assert(!later.messages.some(message => message.id === 'reply:needs-details')); const restored = createChatHistory({ state: structuredClone(f.state), directory: f.directory, save: async () => {} }); assert.deepEqual(await restored.activeContext(f.store), later); assert.deepEqual((await restored.previous('details-completed')).assistantMessage.resolvedQuestionIds, ids);
});

test('只有明确编号解决问题，相同标题不合并，合法编号复用时仅保留最新版本', async () => {
  const f = await fixture(); await complete(f, 'same-titles', 'calendar', '同名事项分别处理', { pendingQuestions: [{ title: '回访', missing: ['date'] }, { title: '回访', missing: ['start'] }] });
  const ids = (await f.history.activeContext(f.store)).pendingQuestions.map(question => question.id); await complete(f, 'similar-text', 'calendar', '回访已经说完了'); assert.equal((await f.history.activeContext(f.store)).pendingQuestions.length, 2);
  await complete(f, 'updated-question', 'calendar', '第一项日期确定，仍缺时刻', { pendingQuestions: [{ id: ids[0], title: '回访', missing: ['start'], secret: 'must-not-persist' }] });
  const context = await f.history.activeContext(f.store); assert.equal(context.pendingQuestions.length, 2); assert.equal(context.pendingQuestions.filter(question => question.id === ids[0]).length, 1); assert.deepEqual(context.pendingQuestions.find(question => question.id === ids[0]).missing, ['start']); assert(!context.messages.find(message => message.id === 'reply:same-titles').pendingQuestions.some(question => question.id === ids[0])); assert(!JSON.stringify(context).includes('must-not-persist'));
  await complete(f, 'resolved-second', 'todo', '只结束第二项', { resolvedQuestionIds: [ids[1]] }); const final = await f.history.activeContext(f.store); assert.deepEqual(final.pendingQuestions.map(question => question.id), [ids[0]]);
});

test('拒绝和失败记录不能解决问题，错误编号不写入解决合同', async () => {
  const f = await fixture(); await complete(f, 'question-to-keep', 'calendar', '明天拜访但没有时间', { pendingQuestions: [{ title: '拜访', missing: ['start'] }] }); const id = (await f.history.activeContext(f.store)).pendingQuestions[0].id;
  const declined = await complete(f, 'bad-resolution', 'general', '越界操作', { declined: true, resolvedQuestionIds: [id] }); assert.equal(declined.assistantMessage.resolvedQuestionIds, undefined); assert.equal(declined.resolvedQuestionIds, undefined);
  const failed = await f.history.begin({ messageId: 'failed-resolution', focus: 'calendar', text: '尝试补充失败' }); await f.history.fail(failed, new Error('fixture-failure')); f.state.chat.messages.at(-1).resolvedQuestionIds = [id]; f.state.chat.requests['message:failed-resolution'].result.resolvedQuestionIds = [id];
  const invalid = await complete(f, 'invalid-resolution', 'calendar', '编号校验', { resolvedQuestionIds: [id, { token: 'private-resolution' }] }); assert.equal(invalid.assistantMessage.resolvedQuestionIds, undefined);
  const context = await f.history.activeContext(f.store); assert.deepEqual(context.pendingQuestions.map(question => question.id), [id]); assert(!JSON.stringify(context).includes('private-resolution')); assert.equal(context.contextPartial, true);
});

test('旧问题和不合法客户端编号生成可复现id，顶层问题也计入24KB', async () => {
  const f = await fixture(); await complete(f, 'legacy-question', 'calendar', '旧式待补问题', { pendingQuestions: [{ id: 'https://private.example/question', title: '旧问题', missing: ['start'] }] });
  delete f.state.chat.messages.at(-1).pendingQuestions[0].id; delete f.state.chat.requests['message:legacy-question'].result.pendingQuestions[0].id;
  const first = await f.history.activeContext(f.store); assert.equal(first.pendingQuestions[0].id, 'reply:legacy-question:q:0'); assert(!JSON.stringify(first).includes('private.example')); assert.deepEqual((await f.history.activeContext(f.store)).pendingQuestions, first.pendingQuestions);
  for (let i = 0; i < 8; i++) await complete(f, `many-questions-${i}`, 'calendar', '新的待补事项', { pendingQuestions: Array.from({ length: 20 }, (_, index) => ({ title: `事项${i}-${index}：${'长'.repeat(150)}`, missing: ['start'] })) });
  const bounded = await f.history.activeContext(f.store); assert.equal(bounded.contextPartial, true); assert(Buffer.byteLength(JSON.stringify(bounded)) <= 24 * 1024); assert(bounded.pendingQuestions.length > 0); assert(bounded.pendingQuestions.every(question => question.title === '旧问题' || question.title.length > 150)); assert.equal(new Set(bounded.pendingQuestions.map(question => question.id)).size, bounded.pendingQuestions.length);
});

for (const [name, start, end] of [
  ['偏移开始和UTC结束', '2099-10-29T17:00:00+08:00', '2099-10-29T10:30:00Z'],
  ['UTC开始和偏移结束', '2099-10-29T09:00:00Z', '2099-10-29T18:30:00+08:00'],
  ['本地开始和UTC结束', '2099-10-29T17:00:00', '2099-10-29T10:30:00Z'],
]) test(`时间投影重新核算90分钟：${name}`, async () => {
  const f = await fixture(), event = { ...EVENT, start, end };
  const draft = eventDraft('ninety-minute-plan'); draft.draft.event = { ...event };
  await complete(f, 'ninety-minutes', 'calendar', '第二场已经约定90分钟，请保留原时间和地址', { facts: facts([event]), drafts: [draft] });
  const stored = f.state.chat.messages.at(-1); Object.assign(stored.facts.events[0], { durationMinutes: 3, localStart: '模型伪造的开始时间', localEnd: '模型伪造的结束时间' }); Object.assign(stored.drafts[0].draft.event, { durationMinutes: 5, localStart: '旧模型的错误本地时间', localEnd: '旧模型的错误结束时间' });
  await complete(f, 'switch-focus', 'todo', '准备第二场会议材料');
  const context = await f.history.activeContext(f.store), projected = context.messages.find(item => item.id === 'reply:ninety-minutes').facts.events[0];
  for (const item of [projected, context.drafts[0].event]) { assert.equal(item.durationMinutes, 90); assert.equal(item.localStart, '2099-10-29 17:00'); assert.equal(item.localEnd, '2099-10-29 18:30'); assert.equal(item.timezone, 'Asia/Shanghai'); assert.equal(item.start, start); assert.equal(item.end, end); assert.equal(item.location, EVENT.location); }
  assert.equal(context.contextPartial, false); assert(!JSON.stringify(context).includes('模型伪造')); assert(!JSON.stringify(context).includes('旧模型的错误'));
  const restored = createChatHistory({ state: structuredClone(f.state), directory: f.directory, timezone: f.timezone, save: async () => {} }); assert.deepEqual(await restored.activeContext(f.store), context);
});

test('缺少事件时区时使用已知查询或工作区时区，计算失败不保留伪造派生值', async () => {
  const f = await fixture(); const event = { ...EVENT, start: '2099-10-29T17:00:00', end: '2099-10-29T18:30:00' }; delete event.timezone; const draft = eventDraft('timezone-fallback'); draft.draft.event = event;
  await complete(f, 'fallback-time', 'calendar', '按本地时间核对', { facts: facts([event]), drafts: [draft] });
  const correct = await f.history.activeContext(f.store); assert.equal(correct.drafts[0].event.durationMinutes, 90); assert.equal(correct.messages.at(-1).facts.events[0].timezone, 'Asia/Shanghai');
  const stored = f.state.chat.messages.at(-1); stored.facts.events[0].start = '无效日期'; stored.facts.events[0].durationMinutes = 999; stored.facts.events[0].localStart = '错误的扩展'; stored.drafts[0].draft.event.end = '无效结束'; stored.drafts[0].draft.event.durationMinutes = 999;
  const invalid = await f.history.activeContext(f.store); assert.equal(invalid.contextPartial, true); const invalidFact = invalid.messages.at(-1).facts.events[0]; assert.equal(invalidFact.start, '无效日期'); assert.equal(invalidFact.durationMinutes, undefined); assert.equal(invalidFact.localStart, undefined); assert.equal(invalid.drafts[0].event.durationMinutes, undefined); assert.equal(invalid.drafts[0].status, 'draft');
});
