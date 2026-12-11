// 本文件用内存日历、模型和回执验证规划编排，禁止访问真实服务器及日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDayPlanService, readPlan } from './day-plan-service.mjs';

const request = { date: '2026-10-23', startTime: '09:00', endTime: '18:00', breakStart: '12:00', breakEnd: '13:00', bufferMinutes: 15, instructions: '报告优先，电话下午再打' };
const clock = '2026-10-22T04:00:00Z';
const signingKey = Buffer.from('memory-only-day-plan-test-key');

// 构造用户任务，调用方可以逐项修改限制。
function task(taskId, extra = {}) { return { taskId, title: taskId, durationMinutes: 60, priority: 2, ...extra }; }

// 每次读写都复制回执，防止共享引用掩盖保存遗漏；认领在内存中原子完成。
function memoryReceipts() {
  const data = new Map();
  return {
    data,
    async get(id) { return structuredClone(data.get(id)); },
    async claim(id, value) { if (data.has(id)) return false; data.set(id, structuredClone(value)); return true; },
    async save(id, value) { data.set(id, structuredClone(value)); },
  };
}

// 创建不含网络及文件依赖的编排服务，并记录所有执行请求。
function fixture(tasks = [task('报告'), task('电话')]) {
  const state = { events: [], todos: [], extracted: [], executed: [], extractions: [], workspaces: 0, now: clock };
  const receipts = memoryReceipts();
  const deps = {
    signingKey, ttlMs: 30 * 60 * 1000, receipts,
    now: () => state.now,
    async workspace(range) { state.workspaces += 1; assert.deepEqual(range, { startDate: request.date, endDate: request.date }); return { events: structuredClone(state.events), todos: structuredClone(state.todos), timezone: 'Asia/Shanghai' }; },
    async extract(messages) {
      state.extractions.push(structuredClone(messages));
      return JSON.stringify({scope:'scheduling', ...(state.extracted.shift() || { tasks, removedTaskIds: [] })});
    },
    async execute(item, planId) { state.executed.push({ item: structuredClone(item), planId }); return { ok: true, calendarChanged: true, reply: `已新增：${item.title}` }; },
  };
  return { state, deps, receipts, service: createDayPlanService(deps) };
}

test('没有任务时先核对日历并追问，不消耗模型或写入', async () => {
  const { service, state } = fixture();
  state.events = [{ id: 'busy', title: '会', start: '2026-10-23 14:00', end: '2026-10-23 15:00' }];
  const result = await service.generate({ ...request, instructions: '' });
  assert.equal(result.plan, null); assert.match(result.clarification, /已有 1 项/);
  assert.equal(state.extractions.length, 0); assert.equal(state.executed.length, 0);
});

test('只改工作窗口会沿用原任务重排，不再次调用模型', async () => {
  const { service, state } = fixture([task('报告')]);
  const first = await service.generate(request);
  const second = await service.generate({ ...request, startTime: '10:00', instructions: '', previousToken: first.token });
  assert.equal(state.extractions.length, 1); assert.equal(second.plan.items[0].startTime, '10:00');
  assert.equal(second.plan.items[0].taskId, first.plan.items[0].taskId); assert.notEqual(second.token, first.token);
});

test('生成只返回可核对的签名草案，未安排任务仍保留限制，不执行日历写入', async () => {
  const { service, state, receipts } = fixture([task('报告', { earliestStart: '13:00', latestEnd: '17:00', priority: 3 }), task('无法容纳', { durationMinutes: 600, earliestStart: '10:00', latestEnd: '16:00' })]);
  const result = await service.generate(request);
  assert.equal(result.ok, true);
  assert.equal(result.plan.items.length, 1);
  assert.equal(result.plan.unscheduled.length, 1);
  assert.equal(result.plan.unscheduled[0].earliestStart, '10:00');
  assert.equal(result.plan.unscheduled[0].durationMinutes, 600);
  assert.equal(state.executed.length, 0);
  assert.equal(receipts.data.size, 0);
  const signed = readPlan(result.token, signingKey, clock);
  assert.deepEqual(signed.plan, result.plan);
  assert.equal(signed.expiresAt, Date.parse(clock) + 30 * 60 * 1000);
});

test('下一轮向模型提供完整上一版，并保留任务标识、来源和未修改限制', async () => {
  const original = task('原报告', { earliestStart: '13:00', latestEnd: '17:00', sourceId: 'todo-1' });
  const { service, state } = fixture([original]);
  state.todos = [{ id: 'todo-1', title: '报告', status: 'active' }];
  const first = await service.generate(request);
  state.extracted.push({ tasks: [{ taskId: original.taskId, durationMinutes: 90 }], removedTaskIds: [], clarification: '' });
  const second = await service.generate({ ...request, instructions: '报告增加半小时', previousToken: first.token });
  const history = JSON.parse(state.extractions[1].find(message => message.role === 'user').content).previous;
  assert.equal(history.items[0].taskId, '原报告');
  assert.equal(history.items[0].earliestStart, '13:00');
  assert.equal(second.plan.items[0].sourceId, 'todo-1');
  assert.equal(second.plan.items[0].taskId, original.taskId);
  assert.equal(second.plan.items[0].earliestStart, original.earliestStart);
  assert.equal(second.plan.items[0].latestEnd, original.latestEnd);
  assert.equal(second.plan.items[0].durationMinutes, 90);
  assert.equal(state.executed.length, 0);
});

test('多轮只有显式声明才取消时间限制，未排下任务也沿用原来源和限制', async () => {
  const original = task('原报告', { earliestStart: '13:00', latestEnd: '17:00', fixedStart: '15:00', sourceId: 'todo-1', durationMinutes: 300 });
  const { service, state } = fixture([original]);
  state.todos = [{ id: 'todo-1', title: '报告', status: 'active' }];
  const first = await service.generate(request);
  assert.equal(first.plan.unscheduled[0].sourceId, 'todo-1');
  state.todos[0].title = '报告的新说明';
  state.extracted.push({ tasks: [{ taskId: original.taskId, durationMinutes: 120, clearConstraints: ['fixedStart'] }], removedTaskIds: [], clarification: '' });
  const second = await service.generate({ ...request, instructions: '报告只需两小时，不固定在三点开始', previousToken: first.token });
  assert.equal(second.plan.items[0].sourceId, 'todo-1');
  assert.equal(second.plan.items[0].earliestStart, '13:00');
  assert.equal(second.plan.items[0].latestEnd, '17:00');
  assert.equal(second.plan.items[0].fixedStart, undefined);
  assert.equal(second.plan.items[0].startTime, '13:00');
  state.extracted.push({ tasks: [{ taskId: original.taskId, clearConstraints: ['sourceId'] }], removedTaskIds: [], clarification: '' });
  await assert.rejects(service.generate({ ...request, previousToken: second.token }), /限制|字段|取消/);
  assert.equal(state.executed.length, 0);
});

test('模型遗漏旧任务时拒绝新版本，用户明确取消时保留取消记录', async () => {
  const { service, state } = fixture();
  const first = await service.generate(request);
  state.extracted.push({ tasks: [task('报告')], removedTaskIds: [], clarification: '' });
  await assert.rejects(service.generate({ ...request, previousToken: first.token }), /遗漏/);
  state.extracted.push({ tasks: [task('报告')], removedTaskIds: ['电话'], clarification: '' });
  const removed = await service.generate({ ...request, instructions: '取消电话', previousToken: first.token });
  assert.deepEqual(removed.plan.removed, [{ taskId: '电话', title: '电话' }]);
  assert.equal(state.executed.length, 0);
});

test('篡改签名或草案正文会拒绝提交，过期凭据也不能执行', async () => {
  const { service, state } = fixture();
  const generated = await service.generate(request);
  const [body, signature] = generated.token.split('.');
  const changed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  changed.plan.items[0].startTime = '08:00';
  const modifiedBody = Buffer.from(JSON.stringify(changed)).toString('base64url');
  await assert.rejects(service.commit({ confirmed: true, token: `${modifiedBody}.${signature}` }), /版本|凭据/);
  const modifiedSignature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  await assert.rejects(service.commit({ confirmed: true, token: `${body}.${modifiedSignature}` }), /版本|凭据/);
  state.now = '2026-10-22T05:00:00Z';
  await assert.rejects(service.commit({ confirmed: true, token: generated.token }), /过期/);
  assert.equal(state.executed.length, 0);
});

test('缺少明确确认时不执行，确认后逐项复用执行器并保留真实回执', async () => {
  const { service, state } = fixture();
  const generated = await service.generate(request);
  for (const confirmed of [undefined, false, 'true', 1]) await assert.rejects(service.commit({ token: generated.token, confirmed }), /确认/);
  assert.equal(state.executed.length, 0);
  const receipt = await service.commit({ token: generated.token, confirmed: true });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.status, 'complete');
  assert.equal(state.executed.length, 2);
  assert.ok(state.executed.every(call => call.item.date === request.date && call.planId === receipt.planId));
  assert.deepEqual(receipt.results.map(item => item.reply), ['已新增：报告', '已新增：电话']);
});

test('提交前读取最新会议，发现新增冲突后拒绝整份方案', async () => {
  const { service, state, receipts } = fixture();
  const generated = await service.generate(request);
  state.events = [{ id: 'new-meeting', title: '临时会议', start: '2026-10-23 09:30', end: '2026-10-23 10:00' }];
  await assert.rejects(service.commit({ token: generated.token, confirmed: true }), /冲突/);
  assert.equal(state.workspaces, 2);
  assert.equal(state.executed.length, 0);
  assert.equal(receipts.data.size, 0);
});

test('同时或随后重复确认只执行一次，并返回已保存的回执', async () => {
  const { service, state } = fixture();
  const generated = await service.generate(request);
  const input = { token: generated.token, confirmed: true };
  const results = await Promise.all([service.commit(input), service.commit(input)]);
  assert.equal(state.executed.length, 2);
  assert.equal(results.filter(item => item.duplicate === true).length, 1);
  const repeated = await service.commit(input);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.status, 'complete');
  assert.equal(repeated.results.length, 2);
  assert.equal(state.executed.length, 2);
});

test('部分失败后停止，保存已成功和失败事项的回执，重复确认不补发', async () => {
  const { service, state, deps, receipts } = fixture([task('报告'), task('电话'), task('报销')]);
  deps.execute = async item => {
    state.executed.push(item.taskId);
    return item.taskId === '电话' ? { ok: false, calendarChanged: false, reply: '权限不足，未创建电话' } : { ok: true, calendarChanged: true, reply: `已新增：${item.title}` };
  };
  const generated = await service.generate(request);
  const input = { token: generated.token, confirmed: true };
  const receipt = await service.commit(input);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, 'partial');
  assert.deepEqual(receipt.results.map(item => [item.taskId, item.ok]), [['报告', true], ['电话', false], ['报销', false]]);
  assert.equal(receipt.results[1].reply, '权限不足，未创建电话');
  assert.equal(receipt.results[2].skipped, true);
  assert.match(receipt.results[2].reply, /未执行|没有执行/);
  assert.equal(generated.plan.items.length, 3);
  assert.deepEqual(await receipts.get(receipt.planId), receipt);
  await service.commit(input);
  assert.deepEqual(state.executed, ['报告', '电话']);
});

test('执行结果不明确时立即停止并保存不明确状态，重复确认不重试', async () => {
  const { service, state, deps } = fixture();
  deps.execute = async item => { state.executed.push(item.taskId); throw new Error('请求已经发出后连接中断'); };
  const generated = await service.generate(request);
  const input = { token: generated.token, confirmed: true };
  const receipt = await service.commit(input);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, 'uncertain');
  assert.equal(receipt.results[0].uncertain, true);
  assert.match(receipt.results[0].reply, /刷新日历/);
  assert.equal(receipt.results[1].skipped, true);
  await service.commit(input);
  assert.deepEqual(state.executed, ['报告']);
});

test('直接修改不调用模型和执行器，沿用任务身份及约束并签发新版本', async () => {
  const { service, state } = fixture([task('报告', { sourceId: 'todo-1', earliestStart: '13:00', latestEnd: '17:00', assumedDuration: true }), task('电话')]);
  state.todos = [{ id: 'todo-1', title: '报告', status: 'active' }];
  const first = await service.generate(request);
  const edited = await service.edit({ token: first.token, changes: [{ taskId: '报告', priority: 3, durationMinutes: 60, sourceId: '伪造来源' }] });
  const report = edited.plan.items.find(item => item.taskId === '报告');
  assert.equal(report.sourceId, 'todo-1');
  assert.equal(report.earliestStart, '13:00');
  assert.equal(report.latestEnd, '17:00');
  assert.equal(report.priority, 3);
  assert.equal(report.assumedDuration, true);
  assert.notEqual(edited.token, first.token);
  assert.equal(state.extractions.length, 1);
  assert.equal(state.executed.length, 0);
  const shorter = await service.edit({ token: edited.token, changes: [{ taskId: '报告', durationMinutes: 30 }] });
  assert.equal(shorter.plan.items.find(item => item.taskId === '报告').assumedDuration, false);
});

test('直接修改可清除指定时间限制和移除任务，拒绝未知任务与重复修改', async () => {
  const { service, state } = fixture([task('报告', { earliestStart: '13:00', latestEnd: '17:00', fixedStart: '15:00' }), task('电话')]);
  const first = await service.generate(request);
  const edited = await service.edit({ token: first.token, changes: [{ taskId: '报告', fixedStart: '', earliestStart: '' }, { taskId: '电话', remove: true }] });
  assert.equal(edited.plan.items[0].taskId, '报告');
  assert.equal(edited.plan.items[0].startTime, '09:00');
  assert.equal(edited.plan.items[0].latestEnd, '17:00');
  assert.equal(edited.plan.items[0].fixedStart, undefined);
  assert.deepEqual(edited.plan.removed, [{ taskId: '电话', title: '电话' }]);
  await assert.rejects(service.edit({ token: edited.token, changes: [{ taskId: '不存在' }] }), /变化|任务/);
  await assert.rejects(service.edit({ token: edited.token, changes: [{ taskId: '报告' }, { taskId: '报告' }] }), /无效/);
  assert.equal(state.extractions.length, 1);
  assert.equal(state.executed.length, 0);
});

test('模型可返回具体追问，围栏 JSON 与空可选字段可解析且不丢旧约束', async () => {
  const { service, state, deps } = fixture([task('报告', { earliestStart: '13:00', latestEnd: '17:00' })]);
  const first = await service.generate(request);
  deps.extract = async () => JSON.stringify({scope:'scheduling', kind:'question',missing:['window'],question:'不得转发这个自由正文'});
  const question = await service.generate({ ...request, instructions: '先规划一下' });
  assert.equal(question.plan, null);
  assert.equal(question.clarification, '你希望从几点安排到几点？');
  deps.extract = async () => `\`\`\`json\n${JSON.stringify({ scope:'scheduling', kind: 'plan', tasks: [{ taskId: '报告', durationMinutes: 75, earliestStart: null, latestEnd: null, sourceId: null, fixedStart: null }], removedTaskIds: [] })}\n\`\`\``;
  const parsed = await service.generate({ ...request, previousToken: first.token });
  assert.equal(parsed.plan.items[0].durationMinutes, 75);
  assert.equal(parsed.plan.items[0].earliestStart, '13:00');
  assert.equal(parsed.plan.items[0].latestEnd, '17:00');
  assert.equal(state.executed.length, 0);
});

test('模型返回整个 null 时给出可读错误，不泄露内部 TypeError', async () => {
  const { service, deps, state } = fixture();
  deps.extract = async () => 'null';
  await assert.rejects(service.generate(request), error => error.name === 'PlanningError' && /任务|核对|有效|格式/.test(error.message));
  assert.equal(state.executed.length, 0);
});

test('模型同时保留及取消同一任务，或取消不存在任务时拒绝草案', async () => {
  const { service, state } = fixture();
  const first = await service.generate(request);
  state.extracted.push({ kind: 'plan', tasks: [task('报告'), task('电话')], removedTaskIds: ['电话'] });
  await assert.rejects(service.generate({ ...request, previousToken: first.token }), /同时|取消/);
  state.extracted.push({ kind: 'plan', tasks: [task('报告'), task('电话')], removedTaskIds: ['不存在'] });
  await assert.rejects(service.generate({ ...request, previousToken: first.token }), /取消|变化/);
  assert.equal(state.executed.length, 0);
});

test('方案过期后仍可查询已保存回执，重复确认不执行也不要求重新创建', async () => {
  const { service, state } = fixture();
  const first = await service.generate(request);
  const input = { token: first.token, confirmed: true };
  const committed = await service.commit(input);
  state.now = '2026-10-22T05:00:00Z';
  const repeated = await service.commit(input);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.planId, committed.planId);
  assert.deepEqual(repeated.results, committed.results);
  assert.equal(state.executed.length, 2);
});

test('执行器声称成功但未确认日历写入时，不能把方案报告为写入成功', async () => {
  const { service, state, deps } = fixture();
  deps.execute = async item => { state.executed.push(item.taskId); return { ok: true, calendarChanged: false, reply: '已收到请求，尚未确认创建' }; };
  const generated = await service.generate(request);
  const input = { token: generated.token, confirmed: true };
  const receipt = await service.commit(input);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.results[0].ok, false);
  assert.ok(['uncertain', 'partial'].includes(receipt.status));
  await service.commit(input);
  assert.deepEqual(state.executed, ['报告']);
});

// 新版本签发时使旧版本失效，不能先后确认两版造成重复排程。
for (const change of [{durationMinutes:90},{fixedStart:'15:00'},{priority:3}]) {
  test(`调整方案后旧版不可写入：${JSON.stringify(change)}`, async () => {
    const {service,state}=fixture([task('报告')]);
    const first=await service.generate(request);
    const second=await service.edit({token:first.token,changes:[{taskId:'报告',...change}]});
    const old=await service.commit({token:first.token,confirmed:true});
    assert.equal(old.status,'superseded'); assert.equal(state.executed.length,0);
    const latest=await service.commit({token:second.token,confirmed:true});
    assert.equal(latest.ok,true); assert.equal(state.executed.length,1);
    await assert.rejects(service.edit({token:first.token,changes:[]}), /替换/);
  });
}

// 确认前再次核对来源，已完成或搁置的事项不能继续写入。
for(const status of ['completed','shelved','archived']) {
  test(`来源待办变为${status}后阻止旧规划写入`,async()=>{
    const {service,state}=fixture([task('报告',{sourceId:'todo-source'})]);
    state.todos=[{id:'todo-source',title:'报告',status:'active'}];
    const draft=await service.generate(request);state.todos[0].status=status;
    await assert.rejects(service.commit({token:draft.token,confirmed:true}),/来源待办/);
    assert.equal(state.executed.length,0);
  });
}
