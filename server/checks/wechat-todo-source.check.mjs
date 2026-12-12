// 微信新建入口只接受模型看得到的真实待办，不能靠数组下标或外部编号划掉事项。
import assert from 'node:assert/strict';
import test from 'node:test';
import { targetForAction } from '../next/core/targets.mjs';
import { resolveFacade } from '../next/agent/tool-facade.mjs';
import { decisionScenarioInstructions } from '../next/agent/decision-instructions.mjs';

const event = { title: '买纸', date: '2026-12-15', startTime: '09:00', startTimeEvidence: '九点' };
const state = { seed_items: [
  { itemNumber: 2, title: '买纸', seedId: 'seed_paper' },
  { itemNumber: 4, title: '开票', seedId: 'seed_invoice' },
  { title: '开票', seedId: 'seed_other' },
  { itemNumber: 5, title: '旧事项', seedId: 'seed_old', status: 'shelved' },
] };
const create = (sourceTodo, extra = {}, context = { state }) =>
  resolveFacade('select_calendar_create', { events: [{ ...event, sourceTodo, ...extra }] }, context);

test('编号按展示顺序留空号，标题也必须唯一', () => {
  for (const target of [{ itemNumber: 2 }, { title: '买纸' }, { itemNumber: 2, title: '买纸' }]) {
    assert.deepEqual(create(target), { toolName: 'calendar.create_event', arguments: { ...event, sourceIds: ['seed_paper'] } });
  }
  for (const target of [null, {}, { itemNumber: 1 }, { itemNumber: '2' }, { title: '开票' }, { title: '旧事项' },
    { itemNumber: 2, title: '开票' }, { seedId: 'seed_other' }]) assert.throws(() => create(target));
});

test('不能用图片、批量、重复或伪造编号顺带完成待办', () => {
  const sourceTodo = { itemNumber: 2 };
  assert.throws(() => create(sourceTodo, {}, { state, inputOrigin: { type: 'image_text' } }));
  assert.throws(() => create(sourceTodo, { title: '开票' }));
  assert.throws(() => create(sourceTodo, { recurrence: { frequency: 'weekly' } }));
  assert.throws(() => create(sourceTodo, { sourceIds: ['seed_invoice'] }));
  assert.throws(() => resolveFacade('select_calendar_create', { events: [{ ...event, sourceTodo }, event] }, { state }));
});

test('协商转发与截图分开说明确认方式，不把图片当文字追问', () => {
  const rules = type => decisionScenarioInstructions({ inputOrigin: { type }, text: '左：时间提议\n右：答复' }).join('\n');
  assert.ok(rules('text').includes('responseMode=review'));
  assert.ok(!rules('image_text').includes('responseMode=review'));
  assert.ok(rules('image_text').includes('select_calendar_create'));
  for (const origin of ['image_text', 'text']) assert.ok(rules(origin).includes('missing=["startTime"]'));
  assert.ok(rules('voice_text').includes('review_full_turn'));
});

test('切换默认日历不改变刚新建那场的来源，来源丢失时停止', () => {
  const request = {
    action: { type: 'request_delete_event', target: { kind: 'last_event' } }, defaultTarget: 'other',
    state: { last_event: { createdByBotAt: '2026-12-11T00:00:00Z', eventId: 'a' },
      last_calendar_write: { kind: 'create', after: { id: 'a' } } },
  };
  assert.equal(targetForAction({ ...request, bindings: { last_calendar_write: 'original' } }), 'original');
  assert.throws(() => targetForAction({ ...request, bindings: {} }), { code: 'UNDO_CALENDAR_REQUIRED' });
});
