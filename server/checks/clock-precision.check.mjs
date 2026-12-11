// 合成日历通过正式的工具校验、组合执行和连接器路径，核对两轮后的最终写入。
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createCalendarDirectory } from '../next/connectors/index.mjs';
import { connectorDraft } from '../next/connectors/events.mjs';
import { applyPatch, mutationPatch } from '../next/connectors/mutations.mjs';
import { loadLegacyCore, prepareCoreAction } from '../next/core/legacy-loader.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';
import { randomBytes } from 'node:crypto';
import { createApplication } from '../next/api/application.mjs';
import { createWechatVerifier, signWechatEnvelope } from '../next/channels/wechat.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { instant } from '../calendar-connectors/time.mjs';

const zone = 'Asia/Shanghai';
const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const base = { title: '灯光验收', date: '2027-05-10', startTime: '14:25', endTime: '14:50' };

test('新建时起止可分别携带零秒，不改变时长、提醒和输入', () => {
  for (const startTime of ['14:25', '14:25:00']) for (const endTime of ['14:50','14:50:00']) {
    const draft = Object.freeze({ ...base, startTime, endTime, reminderMinutes: [15], reminderAtStart: true });
    const event = connectorDraft(draft, zone);
    assert.equal(event.start, '2027-05-10 14:25');
    assert.equal(event.end, '2027-05-10 14:50');
    assert.deepEqual(event.reminderMinutes, [15, 0]);
  }
});

test('跨日和默认时长按原时区计算，改期保持旧日程未改字段', () => {
  const overnight = { ...base, startTime: '23:50:00', endDate: '2027-05-11', endTime: '00:15:00', notes:'保留', location:'二楼' };
  const created = connectorDraft(overnight, zone);
  assert.equal(created.end, '2027-05-11 00:15');
  const patch = Object.freeze({ startTime: '23:55:00' });
  const { event } = applyPatch(created, patch, zone);
  assert.equal(event.start, '2027-05-10 23:55');
  assert.equal(instant(event.end,zone) - instant(event.start,zone), 25*60_000);
  assert.equal(event.notes, overnight.notes);
  assert.equal(event.location, overnight.location);
  const noEnd = connectorDraft({ title:'验收', date:base.date, startTime:'23:45:00' }, zone);
  assert.equal(instant(noEnd.end,zone) - instant(noEnd.start,zone), 3600_000);
});

test('不截断非零秒或时区偏移，也不接受无效钟点、逆序和不存在的本地时间', () => {
  for (const clock of ['13:52:19','19:00:60','22:00:00Z','19:00:00+08:00','24:00:00','19:74','9:20:00', ['14:25']]) {
    for (const key of ['startTime', 'endTime']) {
      assert.throws(() => connectorDraft({ ...base, [key]: clock }, zone));
      assert.throws(() => mutationPatch({ [key]: clock }));
    }
  }
  assert.throws(() => connectorDraft({ ...base, endTime:'14:24:00' },zone));
  assert.throws(() => connectorDraft({ ...base, date:'2027-03-14', startTime:'02:10:00' },'America/New_York'));
});

// 从内存服务提取原始日程，写入仍由正常的目录和适配器发起。
async function fixture({wechat=false, collision=false} = {}) {
  const scope = { tenantId:'fixture', userId:'clock' };
  const repository = createMemoryRepository(), credentials = new Map(), ops = [];
  const rows = [{ id:'old', title:'展柜量尺', start:'2027-05-10 09:00', end:'2027-05-10 09:45', location:'一楼', notes:'带图纸' }];
  if (collision) rows.push({id:'existing',title:'物流签收',start:'2027-05-10 14:35',end:'2027-05-10 14:45'});
  const connector = {
    async discover() { return [{id:'cal-a',name:'演练日历',writable:true}]; },
    async list() { return structuredClone(rows); },
    async create({event, beforeWrite}) {
      await beforeWrite?.(); ops.push('create');
      const saved = { ...event, id:'row'+rows.length }; rows.push(saved); return structuredClone(saved);
    },
    async update({eventId, patch, beforeWrite}) {
      const i = rows.findIndex(row=>row.id===eventId);
      const { event } = applyPatch(rows[i],patch,zone);
      await beforeWrite?.(); ops.push('update'); rows[i] = event; return structuredClone(event);
    }
  };
  const directory = createCalendarDirectory({
    repository, connectorFactory: () => connector,
    secretStore: { async get(_scope,key){ return credentials.get(key); }, async set(_scope,key,value){ credentials.set(key, value); } },
  });
  const registration = await directory.registerAccount(scope, { name:'合成账号', provider:'microsoft', timezone:zone, credentials:{ accessToken:'synthetic-only' } });
  await directory.setDefaultTarget(scope,registration.calendars[0].id);
  const decisions = [
    { toolName:'calendar.update_and_create_events', arguments:{
      updates:[{ target:{kind:'event_query',title:'展柜量尺',date:base.date},patch:{startTime:'11:15:00',startTimeEvidence:'11:15'} }],
      events:[{...base,startTime:'14:25:00',endTime:'14:50:00',startTimeEvidence:'14:25'}],
    }},
    { toolName:'calendar.create_event', arguments:{title:'核对门禁',date:'2027-05-11',startTime:'10:20:00',endTime:'10:40:00',startTimeEvidence:'10:20'} },
  ];
  const settings = { modules, repository, calendarDirectory:directory, clock:()=> '2027-05-09T08:00:00+08:00',
    decisionFactory:()=>({ async decide(request) { return prepareCoreAction(modules, decisions.shift(), request); } }) };
  // 微信签名和业务入口使用原实现，身份目录只绑定本次合成账号。
  const secret = randomBytes(32).toString('hex'), timestamp = Date.parse(settings.clock());
  const verify = createWechatVerifier({secrets: async id => id === 'demo-bot' ? secret : undefined, clock:()=>timestamp});
  const identity = { async resolveWechat({envelope}) {
    const actor = await verify(envelope);
    assert.equal(actor.platformUserId,'demo-member');
    return {scope,authorization:{kind:'wechat',id:'fixture'}};
  }};
  const turn = (messageId,text) => {
    const core = createNaviCore(settings);
    if (!wechat) return core.handle({scope,conversationId:'sample',messageId,text});
    const envelope = signWechatEnvelope({receivingAccountId:'demo-bot',platformUserId:'demo-member',timestamp,conversationId:'sample',messageId,text},secret);
    return createApplication({core,identity}).request({action:'wechat_message',input:{envelope}});
  };
  return {turn, ops, rows, directory, scope};
}

for (const wechat of [false,true]) test((wechat?'微信签名入口':'服务入口')+'组合改期、新建和下一轮补时均只执行一次，重启后同一消息不重写', async () => {
  const { turn, ops, rows, directory, scope } = await fixture({wechat});
  const first = ['one','把明天的展柜量尺改到11:15。明天14:25到14:50灯光验收，后天还有个核对门禁要留二十分钟。'];
  const second = ['two','门禁定在10:20。'];
  const changed = await turn(...first);
  assert.equal(changed.ok,true,JSON.stringify(changed));
  assert.deepEqual(ops,['update','create']);
  const filled = await turn(...second);
  assert.equal(filled.ok,true,JSON.stringify(filled));
  await turn(...first); await turn(...second);
  assert.deepEqual(ops,['update','create','create']);
  assert.equal(rows.length,3);
  const adapter = await directory.bindAdapter(scope);
  const listed = await adapter.listEvents({range:{startDate:base.date,endDate:'2027-05-11'}});
  assert.equal(listed.ok,true);
  assert.deepEqual(listed.data.map(row=>[row.title,row.start,row.end]),[
    ['展柜量尺','2027-05-10 11:15','2027-05-10 12:00'],
    ['灯光验收','2027-05-10 14:25','2027-05-10 14:50'],
    ['核对门禁','2027-05-11 10:20','2027-05-11 10:40'],
  ]);
  assert.equal(rows[0].location,'一楼');
  assert.equal(rows[0].notes,'带图纸');
});

test('零秒格式不能绕过原来的冲突检查，重投仍不会创建重叠日程', async () => {
  const {turn, ops, rows} = await fixture({wechat:true,collision:true});
  const args=['overlap','展柜量尺明天改到11:15，另加一场明天14:25到14:50灯光验收。'];
  const result = await turn(...args);
  assert.match(result.reply,/物流签收|冲突/);
  assert.equal(result.ok,false);
  await turn(...args);
  assert.deepEqual(ops,['update']);
  assert.deepEqual(rows.map(row=>row.title),['展柜量尺','物流签收']);
});
