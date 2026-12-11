// 本文件验证一天规划的时间边界、任务保留和提交复核，全部使用内存数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlanningRequest, buildDayPlan, validatePlanAgainstBusy } from './day-plan-core.mjs';

const base = { date: '2026-10-23', startTime: '09:00', endTime: '18:00', breakStart: '12:00', breakEnd: '13:00', bufferMinutes: 15, instructions: '安排今天' };
const now = '2026-10-22T04:00:00Z';
const timezone = 'Asia/Shanghai';

// 构造独立任务，避免测试依赖服务器及用户数据。
function task(taskId, durationMinutes = 60, extra = {}) { return { taskId, title: taskId, durationMinutes, priority: 2, ...extra }; }

// 用可覆盖参数生成规划，保持每个测试的约束清楚可见。
function plan(tasks, extra = {}) { return buildDayPlan({ request: base, tasks, busy: [], now, timezone, ...extra }); }

test('请求只保留白名单，并拒绝不存在日期及无效参数', () => {
  const result = validatePlanningRequest({ ...base, instructions: '  测试  ', dangerous: 'ignored', previousToken: 'YWJj.MTIz' });
  assert.equal(result.instructions, '测试');
  assert.equal(result.previousToken, 'YWJj.MTIz');
  assert.equal('dangerous' in result, false);
  for (const change of [{ date: '2026-02-29' }, { startTime: '24:00' }, { endTime: '08:00' }, { breakEnd: '11:00' }, { breakStart: '08:00' }, { bufferMinutes: -1 }, { bufferMinutes: 61 }, { instructions: 'a'.repeat(12001) }, { previousToken: '../file' }, { previousToken: '普通文本' }, { previousToken: 'prev_1' }, { bufferMinutes: undefined }]) {
    assert.throws(() => validatePlanningRequest({ ...base, ...change }));
  }
});

test('安排会避开已有会议、午休，并保留任务和会议间缓冲', () => {
  const busy = [{ id: 'meeting', title: '会议', start: '2026-10-23 10:00', end: '2026-10-23 11:00' }];
  const original = structuredClone(busy);
  const result = plan([task('报告', 90), task('电话', 30), task('整理', 30)], { busy });
  assert.deepEqual(result.items.map(item => [item.taskId, item.startTime, item.endTime]), [['电话', '09:00', '09:30'], ['整理', '11:15', '11:45'], ['报告', '13:00', '14:30']]);
  assert.deepEqual(busy, original);
  assert.equal(validatePlanAgainstBusy(result, busy, now), result);
});

test('固定任务先占位，其余任务按优先级和原顺序安排', () => {
  const result = plan([task('普通一'), task('重要', 60, { priority: 3 }), task('固定', 60, { fixedStart: '09:00', priority: 1 }), task('普通二')]);
  assert.deepEqual(result.items.map(item => item.taskId), ['固定', '重要', '普通一', '普通二']);
  assert.equal(result.items[1].startTime, '10:15');
  assert.equal(result.items[2].startTime, '13:00');
});

test('时间不足时保留全部未安排任务，不拆分长任务', () => {
  const tasks = [task('长任务', 600), task('可安排', 60), task('更长任务', 1440)];
  const result = plan(tasks);
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.unscheduled.map(item => item.taskId), ['长任务', '更长任务']);
  assert.equal(result.items.length + result.unscheduled.length, tasks.length);
  assert.ok(result.unscheduled.every(item => item.reason.length > 0));
});

test('固定时间冲突后不擅自移动任务，跨午夜日程也参与避让', () => {
  const busy = [{ id: 'night', title: '通宵任务', start: '2026-10-22 23:00', end: '2026-10-23 09:30' }, { id: 'next', title: '次日', start: '2026-10-24 09:00', end: '2026-10-24 10:00' }];
  const result = plan([task('固定', 30, { fixedStart: '09:15' }), task('其他', 30)], { busy });
  assert.equal(result.unscheduled[0].taskId, '固定');
  assert.equal(result.items[0].startTime, '09:45');
  assert.equal(result.busy.length, 1);
});

test('任务遵守最早开始和最晚结束限制，允许在 24:00 结束', () => {
  const result = plan([task('晚间', 60, { earliestStart: '23:00', latestEnd: '24:00' }), task('错过截止', 60, { earliestStart: '10:00', latestEnd: '10:30' })], { request: { ...base, endTime: '24:00' } });
  assert.equal(result.items[0].startTime, '23:00');
  assert.equal(result.items[0].endTime, '24:00');
  assert.equal(result.unscheduled[0].taskId, '错过截止');
  validatePlanAgainstBusy(result, [], now);
  assert.throws(() => plan([task('无效开始', 1, { fixedStart: '24:00' })]));
  assert.throws(() => plan([], { busy: [{ id: 'invalid', title: '无效开始', start: '2026-10-23 24:00', end: '2026-10-24 01:00' }] }));
});

test('今天按规划时区跳过过去时间，并向上取整秒数', () => {
  const result = plan([task('当日', 30), task('过期固定', 30, { fixedStart: '09:00' })], { request: { ...base, date: '2026-10-22' }, now: '2026-10-22T03:01:30Z' });
  assert.equal(result.items[0].startTime, '11:02');
  assert.equal(result.unscheduled[0].taskId, '过期固定');
  assert.throws(() => validatePlanAgainstBusy(result, [], '2026-10-22T03:03:00Z'), /过期/);
  const past = plan([task('昨天')], { request: { ...base, date: '2026-10-21' } });
  assert.equal(past.items.length, 0);
  assert.equal(past.unscheduled.length, 1);
  assert.throws(() => validatePlanAgainstBusy(past, [], now), /已经过去/);
});

test('提交复核拒绝新增冲突、内部冲突、时长及边界篡改', () => {
  const result = plan([task('报告'), task('电话')]);
  assert.throws(() => validatePlanAgainstBusy(result, [{ id: 'new', title: '临时会议', start: '2026-10-23 09:30', end: '2026-10-23 10:30' }], now), /冲突/);
  for (const change of [{ startTime: '09:00', endTime: '10:00' }, { endTime: '11:30' }, { startTime: '08:00', endTime: '09:00' }, { startTime: '12:00', endTime: '13:00' }]) {
    const altered = structuredClone(result);
    Object.assign(altered.items[1], change);
    assert.throws(() => validatePlanAgainstBusy(altered, [], now));
  }
});

test('无效任务、重复标识、错误时区或缺少当前时间不会生成草案', () => {
  for (const tasks of [Array.from({ length: 13 }, (_, index) => task(String(index))), [task('重复'), task('重复')], [task('错误时长', 0)], [task('错误优先级', 20, { priority: 4 })], [task('错误约束', 30, { earliestStart: '25:00' })]]) assert.throws(() => plan(tasks));
  assert.throws(() => plan([], { timezone: 'Unknown/Zone' }));
  assert.throws(() => plan([], { now: undefined }));
});

test('空任务可返回空草案，估计时长保留来源和可修改说明', () => {
  assert.deepEqual(plan([]).items, []);
  const result = plan([task('估计任务', 45, { assumedDuration: true, sourceId: 'todo-1', ignored: 'discard' })]);
  assert.equal(result.items[0].sourceId, 'todo-1');
  assert.equal('ignored' in result.items[0], false);
  assert.equal(result.assumptions.length, 1);
  assert.match(result.assumptions[0], /45/);
});

// 空闲事件保留显示，但不占用规划时间；未知忙闲仍按占用处理。
for (const title of ['节假日订阅','空闲全天备注','在别处办公']) {
  test(`空闲来源不挡住工作时段：${title}`, () => {
    const event={id:'free',title,start:'2026-10-23 00:00',end:'2026-10-24 00:00',busy:false};
    const result=plan([task('准备材料')],{busy:[event]});
    assert.equal(result.items[0].startTime,'09:00'); assert.equal(validatePlanAgainstBusy(result,[event],now),result);
    const blocked=plan([task('准备材料')],{busy:[{...event,busy:undefined}]});
    assert.equal(blocked.items.length,0);
  });
}
