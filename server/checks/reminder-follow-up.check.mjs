// 用签名微信入口、真实提醒工作者和合成日历检查提醒续接，不访问生产日历或发送微信。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApplication } from '../next/api/application.mjs';
import { createWechatVerifier, signWechatEnvelope } from '../next/channels/wechat.mjs';
import { applyPatch } from '../next/connectors/mutations.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { createCoreStores } from '../next/core/stores.mjs';
import { createReminderWorker } from '../next/delivery/reminders.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const scope = { tenantId: 'synthetic', userId: 'reminder-tests' }, zone = 'Asia/Shanghai';
const eventId = 'evt_' + 'e'.repeat(64), secret = 'synthetic-only-reminder-channel-secret';
const todoTitle = '把彩排表发给美术组', otherTodoTitle = '把彩排表发给灯光组';

// 每组用独立的账户、签名和日历，保存所有写入与发送次数。
async function fixture({ acknowledged = true, sourceKind = 'event', capture, todo = false } = {}) {
  let now = Date.parse('2026-12-11T13:45:00+08:00');
  const clock = () => new Date(now).toISOString(), advance = minutes => { now += minutes * 60000; };
  const repository = createMemoryRepository(), sends = [], writes = [], decisions = [], seen = [];
  const original = { id:eventId, title:'灯光验收', start:'2026-12-11 14:00', end:'2026-12-11 14:30', location:'排练室' };
  let current = original;
  const defaultTarget = { calendarId:'another-calendar', timezone:zone };
  const directory = {
    async getDefaultTarget() { return defaultTarget; },
    async bindAdapter(_scope, { target, readTargets, beforeWrite }) {
      const id = typeof target === 'string' ? target : target.calendarId;
      return {
        target:{calendarId:id, timezone:zone},
        async getEventStatus(ref) {
          assert.equal(id,'source-calendar');
          assert.deepEqual(readTargets,['source-calendar']);
          assert.equal(ref,eventId);
          return current ? {ok:true,status:'present',event:current} : {ok:true,status:'absent',definitive:true};
        },
        async listEvents() { return { ok:true, complete:true, data:current ? [current] : [] }; },
        async updateEvent({eventId:ref,patch}) {
          assert.equal(id,'source-calendar');
          assert.equal(ref,eventId);
          await beforeWrite();
          current = applyPatch(current,patch,zone).event;
          writes.push('update');
          return {ok:true,data:current};
        },
        async deleteEvent({eventId:ref}) {
          assert.equal(id,'source-calendar');
          assert.equal(ref,eventId);
          await beforeWrite();
          current = undefined;
          writes.push('delete');
          return {ok:true,data:{eventId:ref}};
        },
      };
    },
  };
  await repository.transaction(scope, async tx=>{
    await tx.put('core_user','reminder_owner',{mode:'candidate',epoch:'epoch-1',route:{bindingId:'owner'}});
    if (!todo) await tx.put('core_user','reminders',{jobs:modules.reminders.buildWechatReminderJobs(original,[15],{timezone:zone,leadSource:'explicit'}),series:[]});
    await tx.put('calendar-references',eventId,{calendarId:'source-calendar',kind:sourceKind,deleted:false});
  });
  const { seedStore } = createCoreStores({ modules, repository, scope, clock, timezone: zone, todoRemindersEnabled: todo });
  let remindedSeed;
  if (todo) {
    remindedSeed = await seedStore.add({ title: todoTitle, reminderAt: '2026-12-11 13:46', createdAt: clock(), sourceText: todoTitle });
    await seedStore.add({ title: otherTodoTitle, createdAt: clock(), sourceText: otherTodoTitle });
  }
  const verify = createWechatVerifier({ secrets:async()=>secret, clock:()=>now });
  const identity = {
    async assertStoredScope(_scope,{authorization}) { assert.equal(authorization.id,'owner'); return true; },
    async resolveWechat({envelope}) {
      const actor = await verify(envelope);
      return {scope, authorization:{kind:'wechat',id:actor.platformUserId}};
    },
  };
  const worker = () => createReminderWorker({ repository,modules,identity,calendarDirectory:directory,workerId:'synthetic-worker',
    clock:()=>now,send:async request=>{
      sends.push(request.payload.message);
      return acknowledged ? {status:'sent',receipt:{attemptId:request.attemptId}} : {status:'uncertain'};
    } });
  const complete = async payload=>{
    const context = JSON.parse(payload.messages.find(item=>item.role==='user').content);
    if (!payload.tools) return {model:'synthetic',choices:[{message:{role:'assistant',content:JSON.stringify({scope:'scheduling',outcomeStates:[],paragraphs:[]})}}]};
    seen.push(context);
    capture?.(payload);
    const entry = decisions.shift();
    if (!entry) throw Error('额外模型调用');
    const [name,args] = typeof entry==='function'?entry(context):entry;
    return {model:'synthetic',choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call-'+seen.length,type:'function',function:{name:'select_'+name.replaceAll('.','_'),arguments:JSON.stringify(args)}}]}}]};
  };
  const turn = (messageId,text,{conversationId='default',binding='owner'}={})=>{
    const core = createNaviCore({modules,repository,calendarDirectory:directory,clock,complete,todoRemindersEnabled:todo});
    const envelope = signWechatEnvelope({receivingAccountId:'qa-bot',platformUserId:binding,conversationId,messageId,text,timestamp:now},secret);
    return createApplication({core,identity}).request({action:'wechat_message',input:{envelope}});
  };
  return {advance,worker,turn,decisions,seen,sends,writes,repository,seedStore,remindedSeed,getEvent:()=>current,changeEvent:patch=>{current={...current,...patch};}};
}

test('真实发送回执可以续接原日历改期，未发送的提醒不提供目标',async()=>{
  const delivered = await fixture({capture:payload=>assert.ok(payload.tools.some(tool=>(tool.function?.name || tool.name)==='select_calendar_snooze_reminder'))});
  await delivered.worker().tick(scope);
  assert.deepEqual(delivered.sends,['15 分钟后，14:00「灯光验收」，在排练室']);
  delivered.advance(1);
  delivered.decisions.push(context=>{
    assert.equal(context.state.last_event?.eventId,eventId);
    assert.equal(context.state.last_event.reminderContext,true);
    assert.equal(context.specialActionAvailability.snooze,false);
    const ref = context.eventCandidates.find(item=>item.eventId===eventId)?.ref;
    assert.ok(ref);
    return ['calendar.update_event',{target:{kind:'context_event',ref},adjustment:{kind:'shift',minutes:30}}];
  });
  const moved = await delivered.turn('move','推迟半小时');
  assert.equal(moved.ok,true,JSON.stringify(moved));
  assert.equal(delivered.getEvent().start,'2026-12-11 14:30');
  assert.deepEqual(delivered.writes,['update']);
  const unknown = await fixture({acknowledged:false});
  await unknown.worker().tick(scope);
  unknown.advance(1);
  unknown.decisions.push(context=>{
    assert.equal(context.state.last_event,undefined);
    return ['assistant.reply',{kind:'acknowledge'}];
  });
  await unknown.turn('inspect','知道了');
  assert.deepEqual(unknown.writes,[]);
});

test('取消会议先回读并等待确认，改过的源事项不能用旧预览直接删除',async()=>{
  for (const changed of [false,true]) {
    const f = await fixture({sourceKind:'instance'});
    await f.worker().tick(scope);
    f.advance(1);
    f.decisions.push(['calendar.delete_event',{target:{kind:'last_event'},confirmed:true}],['calendar.confirm_delete',{confirmed:true}]);
    const preview = await f.turn('request','不开了');
    assert.match(preview.reply,/灯光验收/);
    assert.deepEqual(f.writes,[]);
    if(changed) f.changeEvent({start:'2026-12-11 15:00',end:'2026-12-11 15:30'});
    f.advance(1);
    const confirmed = await f.turn('confirm','确认删除');
    if(changed) {
      assert.equal(confirmed.ok,false,JSON.stringify(confirmed));
      assert.deepEqual(f.writes,[]);
    } else {
      assert.equal(confirmed.ok,true,JSON.stringify(confirmed));
      assert.deepEqual(f.writes,['delete']);
    }
  }
});

test('微信待办提醒送达后可顺延和完成，保留其他待办与未办约会', async () => {
  const f = await fixture({ todo: true });
  f.decisions.push(['assistant.clarify', { missing: ['startTime'], question: '哪会儿开始？',
    createDraft: { title: '排练室复查', date: '2026-12-12', preferredWindow: 'afternoon' } }]);
  const asked = await f.turn('unrelated-appointment', '明天下午排练室复查');
  assert.equal(asked.actionType, 'clarify');
  f.advance(1);
  assert.equal((await f.worker().tick(scope)).sent, 1);
  f.decisions.push(context => {
    assert.equal(context.lastTodoReminder.title, todoTitle);
    assert.equal(context.specialActionAvailability.snooze, true);
    assert.ok(context.conversation.pending.some(item => item.draft.title === '排练室复查'));
    return ['calendar.snooze_reminder', { minutes: 30, evidence: '半小时' }];
  });
  const snoozed = await f.turn('todo-snooze', '晚半小时再提醒我');
  assert.equal(snoozed.ok, true, JSON.stringify(snoozed));
  assert.match(snoozed.reply, /14:16.*再提醒/);
  const repeated = await f.turn('todo-snooze', '晚半小时再提醒我');
  assert.equal(repeated.reply, snoozed.reply);
  f.advance(1);
  f.decisions.push(['calendar.snooze_reminder', { minutes: 30, evidence: '半小时' }]);
  const followAgain = await f.turn('todo-snooze-again', '还是晚半小时再提醒');
  assert.match(followAgain.reply, /14:16.*再提醒/);
  const pendingJobs = () => f.repository.read(scope, 'core_user', 'reminders').then(row => row.data.jobs.filter(job => job.status === 'pending'));
  assert.deepEqual((await pendingJobs()).map(job => job.todo.seedId), [f.remindedSeed.seedId]);
  f.decisions.push(context => {
    assert.equal(context.specialActionAvailability.finishTodoReminder, true);
    return ['todo.finish_reminder', { operation: 'complete' }];
  });
  const completed = await f.turn('todo-complete', '刚刚搞定了');
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.match(completed.reply, new RegExp(todoTitle));
  assert.deepEqual((await f.seedStore.list()).map(item => item.title), [otherTodoTitle]);
  assert.deepEqual(await pendingJobs(), []);
  assert.deepEqual(f.writes, []);
  f.advance(45);
  await f.worker().tick(scope);
  assert.equal(f.sends.length, 1);
});

test('结果未知、其他会话或绑定、已变化的待办提醒不能被接话核销', async () => {
  const cases = [
    { acknowledged: false }, { acknowledged: true, conversationId: 'other' },
    { acknowledged: true, binding: 'another-wechat-user' }, { acknowledged: true, moved: true },
  ];
  for (const { acknowledged, conversationId, binding, moved } of cases) {
    const f = await fixture({ todo: true, acknowledged });
    f.advance(1);
    await f.worker().tick(scope);
    if (moved) await f.seedStore.update([f.remindedSeed.seedId], { reminderAt: '2026-12-11 15:00' });
    f.decisions.push(context => {
      assert.equal(context.lastTodoReminder, undefined);
      assert.equal(context.specialActionAvailability.finishTodoReminder, false);
      return ['todo.finish_reminder', { operation: 'complete' }];
    }, ['assistant.clarify', { missing: ['target'], question: '你说的是哪件事？' }]);
    const result = await f.turn('wrong-reminder', '搞定了', { conversationId, binding });
    assert.equal(result.actionType, 'clarify', JSON.stringify(result));
    assert.equal((await f.seedStore.list()).length, 2);
    assert.deepEqual(f.writes, []);
  }
});

test('模型选择只延后提醒，重投同一条消息、重复交代和工作者重启都只发一次',async()=>{
  const f = await fixture();
  await f.worker().tick(scope);
  f.advance(1);
  f.decisions.push(['assistant.reply',{kind:'acknowledge'}]);
  await f.turn('okay','好');
  f.decisions.push(['calendar.snooze_reminder',{minutes:10,evidence:'10 分钟'}]);
  const result = await f.turn('snooze','10 分钟后再提醒我');
  assert.equal(result.actionType,'snooze_reminder',JSON.stringify(result));
  assert.equal(result.reply,'好，我 13:56 再提醒你「灯光验收」。');
  assert.equal(result.calendarChanged,false);
  assert.deepEqual(await f.turn('snooze','10 分钟后再提醒我'),result);
  f.decisions.push(['calendar.snooze_reminder',{minutes:20,evidence:'20 分钟'}]);
  const prior = await f.turn('again','20 分钟后再提醒我');
  assert.match(prior.reply,/已经设了 13:56/);
  assert.deepEqual(f.writes,[]);
  f.advance(10);
  assert.equal((await f.worker().tick(scope)).sent,1);
  assert.equal((await f.worker().tick(scope)).sent,0);
  assert.equal(f.sends.length,2);
  assert.equal(f.getEvent().start,'2026-12-11 14:00');
});

test('另一个绑定或会话不提供提醒上下文，系列不能当作一个实例操作',async()=>{
  const f = await fixture();
  await f.worker().tick(scope);
  f.advance(1);
  for (const [id,options] of [['other-binding',{binding:'guest'}],['other-chat',{conversationId:'secondary'}]]) {
    f.decisions.push(context=>{
      assert.equal(context.state.last_event,undefined);
      return ['assistant.reply',{kind:'acknowledge'}];
    });
    await f.turn(id,'知道了',options);
  }
  const series = await fixture({sourceKind:'series'});
  await series.worker().tick(scope);
  series.advance(1);
  series.decisions.push(context=>{
    assert.equal(context.state.last_event,undefined);
    return ['assistant.reply',{kind:'acknowledge'}];
  });
  await series.turn('series','知道了');
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(series.writes,[]);
});
