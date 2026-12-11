// 只用内存仓库、合成账号和本机 HTTP 检查夜间整理，不触发真实日历和模型。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createMemoryRepository } from '../next/persistence/index.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createNightlyMemoryDream } from '../next/runtime/memory-dream.mjs';
import { createRuntime } from '../next/runtime/index.mjs';
import { executeScheduleProposal } from '../next/legacy/agent-api/schedule-flow.js';
import { selectSchedulePreferencesFromMemoryDream } from '../next/legacy/scheduler/index.js';

const legacyDirectory = fileURLToPath(new URL('../next/legacy/', import.meta.url));
const modules = await loadLegacyCore(legacyDirectory);
const scope = label => ({ tenantId: 'nightly-tests', userId: label });
const jobId = 'memory-dream-nightly';
const now = '2026-12-11T03:00:00+08:00';
const experience = (...observations) => ({ observations, entries: [], dreamRuns: [] });
const observation = (id, observedAt, startTime = '16:00') => ({
  id, requestId:id, actionType:'create_event', ok:true, reply:'已记下', observedAt,
  createdEvents:[{ title:'合成检查', date:'2026-12-12', startTime }],
});

// 同一实例和重启实例都从仓库的范围锁与回执判断是否已经执行。
function fixture({ timestamp = Date.parse(now), repository = createMemoryRepository() } = {}) {
  const zones = new Map(), blocked = new Set();
  const calendarDirectory = { async getDefaultTarget({userId}) { return zones.has(userId) ? { timezone:zones.get(userId) } : undefined; } };
  const worker = () => createNightlyMemoryDream({modules,repository,calendarDirectory,clock:()=>timestamp,isActive:async ({userId})=>!blocked.has(userId)});
  const setTime = input => { timestamp = Date.parse(input); };
  const seed = (user, data) => repository.transaction(user, tx=>tx.put('core_user','experience',data));
  return { repository,worker,zones,blocked,setTime,seed };
}

test('每个范围在各自的凌晨三点运行，竞争和重启共用一份回执',async()=>{
  const f = fixture({timestamp:Date.parse('2026-12-11T02:59:59+08:00')});
  const shanghai=scope('shanghai'), ny=scope('new-york'), denied=scope('denied');
  f.zones.set(ny.userId,'America/New_York');
  f.blocked.add(denied.userId);
  await f.seed(shanghai,experience(observation('one','2026-12-10T08:11:00Z')));
  await f.seed(ny,experience(observation('two','2026-12-10T12:00:00Z')));
  assert.equal((await f.worker().tick(shanghai)).status,'not_due');
  assert.equal((await f.worker().tick(ny)).status,'complete');
  f.setTime(now);
  assert.equal((await f.worker().tick(denied)).status,'inactive');
  const d = await Promise.all([f.worker().tick(shanghai), f.worker().tick(shanghai), f.worker().tick(shanghai)]);
  assert.equal(d.filter(result=>result.status==='complete').length,1);
  assert.equal(d.filter(result=>result.status==='already_done').length,2);
  assert.equal((await f.worker().tick(shanghai)).status,'already_done');
  assert.equal((await f.repository.read(shanghai,'core_user',jobId)).data.date,'2026-12-11');
  assert.equal((await f.repository.read(ny,'core_user',jobId)).data.date,'2026-12-10');
  assert.equal(await f.repository.read(denied,'core_user',jobId),undefined);
  assert.equal((await f.repository.read(shanghai,'core_user','experience')).data.dreamRuns.length,1);
});

test('整理与回执原子保存，失败可恢复，夏令时时钟不会重复计入已经读取的记录',async()=>{
  const state=createMemoryRepository(), timezone='America/New_York', person=scope('spring');
  let failReceipt=true;
  const repository={...state,transaction:(who,work)=>state.transaction(who,tx=>work({...tx,put:async (collection,id,data,options)=>{
    if (id===jobId&&failReceipt) throw Error('模拟回执写入失败');
    return tx.put(collection,id,data,options);
  }}))};
  const f=fixture({repository,timestamp:Date.parse('2026-03-07T03:00:00-05:00')});
  f.zones.set(person.userId,timezone);
  await f.seed(person,experience(observation('old-edge','2026-03-07T08:00:00Z')));
  await assert.rejects(f.worker().tick(person),/模拟回执/);
  assert.equal((await state.read(person,'core_user','experience')).data.dreamRuns.length,0);
  failReceipt=false;
  assert.equal((await f.worker().tick(person)).observationCount,1);
  const before=await state.read(person,'core_user','experience');
  await state.transaction(person,tx=>tx.put('core_user','experience',{
    ...before.data,observations:[...before.data.observations,observation('after','2026-03-07T08:00:00.001Z')],
  },{expectedRevision:before.revision}));
  f.setTime('2026-03-08T02:59:59-04:00');
  assert.equal((await f.worker().tick(person)).status,'not_due');
  f.setTime('2026-03-08T03:00:00-04:00');
  const next=await f.worker().tick(person);
  assert.equal(next.observationCount,1);
  const runs=(await state.read(person,'core_user','experience')).data.dreamRuns;
  assert.equal(runs.length,2);
  assert.equal(runs[1].since,'2026-03-07T08:00:00.001Z');
});

test('整理出的待办时间进入排程推荐，历史安排次数不自动确认成偏好',async()=>{
  const f=fixture(), person=scope('planner');
  const item={seedId:'seed_light',title:'整理灯光样片',targetDate:'2026-12-12',reminderAt:'2026-12-12 14:30',createdAt:'2026-12-10T08:45:00Z'};
  const confirmed={version:1,updatedAt:'2026-12-10T08:00:00Z',entries:[]};
  const before=experience(observation('a','2026-12-10T05:00:00Z'),observation('b','2026-12-10T06:00:00Z'));
  before.entries.push({id:'preferred-qualified',kind:'preference_candidate',summary:'已确认 11:30',sourceIds:['confirmed-by-user'],
    metadata:{preferredStartTimes:['11:30'],reasonCodes:['user_confirmed_preference']},confidence:1,status:'stable',reinforcementCount:2,
    firstSeenAt:'2026-12-10T08:00:00Z',lastSeenAt:'2026-12-10T08:00:00Z',updatedAt:'2026-12-10T08:00:00Z'});
  await f.seed(person,before);
  await f.repository.transaction(person,async tx=>{
    await tx.put('core_user','todos',[item]);
    await tx.put('core_user','confirmed_memory',confirmed);
  });
  assert.equal((await f.worker().tick(person)).status,'complete');
  const snapshot=(await f.repository.read(person,'core_user','experience')).data;
  assert.ok(snapshot.entries.some(entry=>entry.kind==='preference_candidate'&&entry.status==='candidate'&&entry.summary.includes('16:00')));
  assert.deepEqual(selectSchedulePreferencesFromMemoryDream(snapshot.entries),{preferredStartTimes:['11:30']});
  assert.deepEqual((await f.repository.read(person,'core_user','confirmed_memory')).data,confirmed);
  const state=modules.state.createShortTermStateStore({seed_items:[item]});
  const context={
    calendar:{listEvents:async()=>({ok:true,complete:true,data:[]}),createEvent:assert.fail},
    memoryDreamStore:modules.dream.createMemoryMemoryDreamStore(snapshot),now,timezone:'Asia/Shanghai',presentation:'wechat',
  };
  const proposal=await executeScheduleProposal({...context,action:{type:'propose_schedule',items:[]},state});
  assert.equal(proposal.ok,true,JSON.stringify(proposal));
  assert.equal(state.snapshot().pending_schedule.options[0].items[0].startTime,'14:30');
  // 没指定具体钟点时，原来确认过的偏好继续影响推荐顺序。
  const unspecified=modules.state.createShortTermStateStore();
  const defaults=await executeScheduleProposal({...context,action:{type:'propose_schedule',date:'2026-12-12',items:[{title:'资料校核',durationMinutes:30}]},state:unspecified});
  assert.equal(defaults.ok,true,JSON.stringify(defaults));
  assert.equal(unspecified.snapshot().pending_schedule.options[0].items[0].startTime,'11:30');
});

test('combined 真实启动监听，注册后只通过本机夜间工作者处理授权范围',async()=>{
  let time = Date.parse('2026-12-11T02:59:00+08:00'), credential;
  const repository=createMemoryRepository(), placeholder=join(legacyDirectory,'unused-test-directory');
  const config={version:1,role:'combined',legacyDirectory,http:{host:'127.0.0.1',port:0},
    repository:{type:'file',directory:placeholder},secretsDirectory:placeholder,model:{envFile:join(placeholder,'unused-model')}};
  const app=await createRuntime(config,{repository,now:()=>time,secretStore:{get:assert.fail,set:assert.fail},complete:assert.fail,
    calendars:{getDefaultTarget:async()=>({timezone:'Asia/Shanghai'}),bindAdapter:assert.fail},
    onCredentialIssued:async value=>{credential=value.token;},
  });
  const password='synthetic-only-password-483!';
  try {
    const address=await app.start();
    const root='http://127.0.0.1:'+address.port;
    assert.deepEqual(await (await fetch(root+'/health')).json(),{ok:true,service:'navi-next'});
    await app.application.request({action:'register',input:{email:'nightly@example.test',password,displayName:'Nightly Test'}});
    await app.application.request({action:'verify_email',input:{token:credential}});
    const session=await app.application.request({action:'login',input:{email:'nightly@example.test',password}});
    await app.application.request({action:'me'}, {token:session.token});
    await repository.transaction(session.scope,tx=>tx.put('core_user','experience',experience(observation('entry','2026-12-10T06:00:00Z'))));
    assert.equal((await app.memoryDreamWorker.sweep()).failed,0);
    assert.equal(await repository.read(session.scope,'core_user',jobId),undefined);
    time=Date.parse(now);
    assert.equal((await app.memoryDreamWorker.sweep()).failed,0);
    assert.equal((await repository.read(session.scope,'core_user',jobId)).data.date,'2026-12-11');
  } finally { await app.close(); }
});
