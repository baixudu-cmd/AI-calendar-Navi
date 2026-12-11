// 使用真实微信、日历目录和连接器代码，仅替换账号、模型和网络。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { caldavConnector } from '../calendar-connectors/caldav.mjs';
import { parseICalendar } from '../calendar-connectors/ical.mjs';
import { instant } from '../calendar-connectors/time.mjs';
import { createApplication } from '../next/api/application.mjs';
import { eligibleFastCreate } from '../next/agent/fast-create.mjs';
import { createWechatVerifier, signWechatEnvelope } from '../next/channels/wechat.mjs';
import { createCalendarDirectory } from '../next/connectors/index.mjs';
import { connectorDraft } from '../next/connectors/events.mjs';
import { loadLegacyCore, prepareCoreAction } from '../next/core/legacy-loader.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';

const timezone = 'Asia/Shanghai';
const syntheticLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));

// 模拟飞书按回执返回同一份周期条件；每次发送从原生业务入口重新装配服务。
async function feishuFixture(collides = false) {
  const repository = createMemoryRepository(), secrets = new Map(), writes = [];
  const scope = { tenantId: 'test', userId: 'recurring-test' };
  const now = '2027-01-30T10:00:00+08:00', timestamp = Date.parse(now), secret = 'test-only-signed-recurrence-token';
  const point = local => ({ timestamp: String(instant(local, timezone) / 1000), timezone });
  const calendarDirectory = createCalendarDirectory({
    repository,
    secretStore: { get: async (_, key) => secrets.get(key), set: async (_, key, value) => secrets.set(key, value) },
    connectorOptions: {
      lookup: syntheticLookup,
      async fetch(address, request) {
        const url = new URL(address);
        let data;
        if (request.method === 'POST' && url.pathname.endsWith('/events')) {
          const event = JSON.parse(request.body);
          writes.push(event);
          data = { event: { ...event, event_id: 'synthetic-series_0' } };
        } else if (url.pathname.endsWith('/instance_view')) {
          const start = point('2027-03-31 09:00');
          const inRange = Number(url.searchParams.get('start_time')) <= Number(start.timestamp) &&
            Number(url.searchParams.get('end_time')) > Number(start.timestamp);
          data = { has_more: false, items: collides && inRange ? [{
            event_id: 'conflict-event', summary: '已有培训', start_time: start, end_time: point('2027-03-31 09:30'),
          }] : [] };
        } else if (url.pathname.endsWith('/calendars/test')) {
          data = { calendar: { calendar_id: 'test', summary: '隔离日历', role: 'owner' } };
        } else {
          throw Error('合成飞书未注册这条请求');
        }
        return Response.json({ code: 0, data });
      },
    },
  });
  const account = await calendarDirectory.registerAccount(scope, {
    name: '隔离飞书', provider: 'feishu', timezone, credentials: { accessToken: 'test-only', calendarId: 'test' },
  });
  await calendarDirectory.setDefaultTarget(scope, account.calendars[0].id);
  const verify = createWechatVerifier({ secrets: async () => secret, clock: () => timestamp });
  const identity = { async resolveWechat({ envelope }) { await verify(envelope); return { scope, authorization: { kind: 'wechat', id: 'fixture-only' } }; } };
  const selection = { toolName: 'calendar.create_recurring_event', arguments: {
    title: '材料盘点', date: '2027-01-31', startTime: '09:00', startTimeEvidence: '九点',
    recurrence: { frequency: 'monthly', interval: 2, until: '2027-05-31' },
    reminderAtStart: true,
  } };
  const envelope = signWechatEnvelope({
    receivingAccountId: 'bot', platformUserId: 'member', timestamp,
    conversationId: 'calendar', messageId: 'recurrence-1', text: '从1月31日开始，每两个月31日早上九点提醒我材料盘点，到5月31日。',
  }, secret);
  const turn = () => {
    const core = createNaviCore({ modules, repository, calendarDirectory, clock: () => now,
      decisionFactory: () => ({ decide: async request => prepareCoreAction(modules, selection, request) }),
    });
    return createApplication({ core, identity }).request({ action: 'wechat_message', input: { envelope } });
  };
  return { turn, writes };
}

test('微信真实日历目录向飞书只提交一次包含截止与间隔的月度系列', async () => {
  const { turn, writes } = await feishuFixture();
  const result = await turn();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.reply, /每2个月重复，截至2027-05-31/);
  assert.deepEqual(await turn(), result);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].recurrence, 'FREQ=MONTHLY;INTERVAL=2;UNTIL=20270531T155959Z');
  assert.deepEqual(writes[0].reminders, [{ minutes: 0 }]);
});

test('第2次月度发生日撞会时，微信流程保留确认并且没有写入', async () => {
  const { turn, writes } = await feishuFixture(true);
  const result = await turn();
  assert.equal(result.actionType, 'create_conflict', JSON.stringify(result));
  assert.match(result.reply, /已有培训/);
  assert.match(result.reply, /确认/);
  assert.equal(writes.length, 0);
});

test('CalDAV 生成年度 RRULE，公共订阅和导入展开都跳过非闰年', async () => {
  const calendarUrl = 'https://calendar.example.test/test/';
  const requests = [];
  const connector = caldavConnector({ credentials: { url: calendarUrl, username: 'test-user', password: 'test-password' } }, {
    lookup: syntheticLookup,
    async fetch(url, init) {
      requests.push({ url, ...init });
      return new Response(null, { status: 201, headers: { etag: '"new-version"' } });
    },
  });
  const draft = {
    title: '闰日现场盘点', date: '2096-02-29', startTime: '09:00', endTime: '09:30',
    recurrence: { frequency: 'yearly', interval: 2, count: 3 }, reminderAtStart: true,
  };
  const event = connectorDraft(draft, timezone);
  const saved = await connector.create({ calendar: { id: calendarUrl, writable: true }, requestId: 'annual-series', event });
  assert.equal(saved.etag, '"new-version"');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].headers['If-None-Match'], '*');
  assert.match(requests[0].body, /RRULE:FREQ=YEARLY;INTERVAL=2;COUNT=3\r\n/);
  const cases = [
    ['2096-02-28', '2096-03-02', ['2096-02-29T01:00:00.000Z']],
    ['2100-02-28', '2100-03-02', []],
    ['2104-02-28', '2104-03-02', ['2104-02-29T01:00:00.000Z']],
    ['2108-02-28', '2108-03-02', ['2108-02-29T01:00:00.000Z']],
    ['2112-02-28', '2112-03-02', []],
  ];
  for (const [startDate, endDate, starts] of cases) {
    const rows = parseICalendar(requests[0].body, { range: { startDate, endDate }, timezone });
    assert.deepEqual(rows.map(row => row.start), starts);
    for (const row of rows) assert.equal(row.seriesId, 'annual-series');
  }
});


test('快捷创建遇到每月、每年或隔期的交代留给完整模型', () => {
  const context = { currentDate: '2027-01-30', state: {}, text: '请记录明天九点盘点' };
  const origin = { type: 'text' }, focus = { mode: 'all' };
  assert.ok(eligibleFastCreate(context, origin, focus));
  for (const schedule of ['每月一次', '每年同一天', '隔两个月一次']) {
    assert.equal(eligibleFastCreate({ ...context, text: context.text + '，' + schedule }, origin, focus), undefined);
  }
});
