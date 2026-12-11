// 用签名微信请求验证邀请落表和空档话术，只绑定隔离日历与内存仓库。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApplication } from '../next/api/application.mjs';
import { createWechatVerifier, signWechatEnvelope } from '../next/channels/wechat.mjs';
import { loadLegacyCore } from '../next/core/legacy-loader.mjs';
import { createNaviCore } from '../next/core/service.mjs';
import { createMemoryRepository } from '../next/persistence/memory.mjs';
import { createSandbox } from './sandbox.mjs';

const modules = await loadLegacyCore(fileURLToPath(new URL('../next/legacy/', import.meta.url)));
const clock = () => '2026-12-11T09:00:00+08:00';

// 桩模型只决定动作，服务仍会按真实微信路径校验工具并读取或写入测试日历。
async function fixture({ events = [], memory = [], completeRead = true, choices }) {
  const scope = { tenantId: 'synthetic', userId: 'meeting-qa' };
  const secret = 'synthetic-only-availability-secret';
  const repository = createMemoryRepository();
  if (memory.length) await repository.transaction(scope, tx => tx.put('core_user', 'confirmed_memory', {
    version: 1, updatedAt: clock(), entries: memory.map((entry, i) => ({ id: 'qa-' + i, revision: 1, status: 'active', confirmedAt: clock(), memory: entry })),
  }));
  const traces = [];
  const reads = [];
  const sandbox = createSandbox({ id: 'copy-draft', now: clock(), initialEvents: events }, {
    createMemorySeedLiteStore: modules.seed.createMemorySeedLiteStore,
    createMemoryWechatReminderStore: modules.reminders.createMemoryWechatReminderStore,
  });
  const adapter = { ...sandbox.calendar, async listEvents(query) {
    reads.push(query);
    return { ...await sandbox.calendar.listEvents(query), complete: completeRead };
  } };
  const verify = createWechatVerifier({ secrets: async () => secret, clock: () => Date.parse(clock()) });
  const core = createNaviCore({ modules, repository, clock,
    calendarDirectory: {
      async getDefaultTarget() { return { calendarId: 'qa', timezone: 'Asia/Shanghai' }; },
      async bindAdapter() { return adapter; },
    },
    async complete(payload) {
      const user = JSON.parse(payload.messages.find(message => message.role === 'user').content);
      if (!payload.tools) return { model: 'synthetic', choices: [{ message: { role: 'assistant', content: JSON.stringify({
        scope: 'scheduling', outcomeStates: (user.operations || []).map(({ operationId, state }) => ({ operationId, state })), paragraphs: [],
      }) } }] };
      const choice = choices.shift();
      if (!choice) throw Error('多了一次模型选择');
      const [name, args] = typeof choice === 'function' ? choice(user) : choice;
      return { model: 'synthetic', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'qa-choice-' + choices.length, type: 'function', function: { name: 'select_' + name.replaceAll('.', '_'), arguments: JSON.stringify(args) } }],
      } }] };
    },
  });
  const tracedCore = { ...core, handle: input => core.handle({ ...input, onTrace: trace => traces.push(trace) }) };
  const app = createApplication({ core: tracedCore, identity: { async resolveWechat({ envelope }) {
    const actor = await verify(envelope);
    return { scope, authorization: { kind: 'wechat', id: actor.platformUserId } };
  } } });
  const turn = (messageId, text) => app.request({ action: 'wechat_message', input: { envelope: signWechatEnvelope({
    receivingAccountId: 'qa-bot', platformUserId: 'qa-wechat', conversationId: 'qa-chat', messageId, text, timestamp: Date.parse(clock()),
  }, secret) } });
  return { turn, events: sandbox.events, traces, reads };
}

test('微信约时间话术使用真实空档、对应联系人习惯和线下余量', async () => {
  const events = [
    { id: 'busy-offline', title: '私人事项', start: '2026-12-16 14:00', end: '2026-12-16 15:00', location: '展馆南门' },
    { id: 'busy-online', title: '线上事项', start: '2026-12-17 14:00', end: '2026-12-17 15:00', location: 'Zoom 123 456 789' },
  ];
  const memory = [
    { kind: 'time_boundary', scope: 'meetings', subject: '丁宁', earliestStart: '13:40', latestEnd: '16:30' },
    { kind: 'time_boundary', scope: 'meetings', subject: '八号', earliestStart: '17:00' },
  ];
  const f = await fixture({ events, memory, choices: [
    ['calendar.draft_availability_message', { dates: ['2026-12-16', '2026-12-17'], preferredWindow: 'afternoon', durationMinutes: 30,
      scopeRemainder: ['external_communication'] }],
  ] });
  const response = await f.turn('copy-draft', '看周三周四下午我什么时候有空跟丁宁聊半小时，给我一段能转发的话。');
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(response.actionType, 'draft_availability_message');
  assert.equal(response.reply, '我 12/16（周三）15:15–16:30、12/17（周四）15:00–16:30 有空，你看哪个时间方便？');
  assert.doesNotMatch(response.reply, /私人事项|线上事项|展馆|Zoom|丁宁/u);
  assert.deepEqual(f.reads, [{ range: { startDate: '2026-12-16', endDate: '2026-12-17' } }]);
  assert.deepEqual(f.events, events);
});

test('约时间默认避开午休，明确给十二点仍按原话查', async () => {
  const date = '2026-12-12';
  const f = await fixture({ choices: [
    ['calendar.draft_availability_message', { dates: [date], preferredWindow: 'afternoon' }],
    ['calendar.draft_availability_message', { dates: [date], preferredWindow: 'afternoon', startTime: '12:00', endTime: '13:00' }],
  ] });
  const afternoon = await f.turn('afternoon-copy', '看看周六下午什么时候空，给我一句能发过去的话。');
  assert.equal(afternoon.reply, '我 12/12（周六）13:30–18:00 有空，这个时间方便吗？');
  const noon = await f.turn('noon-copy', '再看看周六12点到13点有空吗，写一句给对方。');
  assert.equal(noon.reply, '我 12/12（周六）12:00–13:00 有空，这个时间方便吗？');
  assert.deepEqual(f.events, []);
});

test('日历只读到一部分时不编造空档，也不写日程', async () => {
  const f = await fixture({ completeRead: false, choices: [
    ['calendar.draft_availability_message', { dates: ['2026-12-16'], preferredWindow: 'afternoon' }],
  ] });
  const response = await f.turn('partial-draft', '看看周三下午能约什么时候，帮我拟句话发过去。');
  assert.equal(response.ok, false);
  assert.match(response.reply, /查不到完整日历/u);
  assert.deepEqual(f.events, []);
});

const invitations = [
  {
    title: '舞台长线复盘', platform: '腾讯会议', id: '415951092', url: 'https://meeting.tencent.com/dm/QA-12', passcode: '4187',
    text: '某某邀请您参加腾讯会议\n会议主题：舞台长线复盘\n会议时间：2026/12/16 15:00–16:00 (GMT+08:00) 中国标准时间\n点击链接入会：\nhttps://meeting.tencent.com/dm/QA-12\n#腾讯会议：415-951-092\n会议密码：4187',
  },
  {
    title: '巡演排期核对', platform: '飞书会议', id: '677488009', url: 'https://vc.feishu.cn/j/677488009', passcode: '9984',
    text: '飞书视频会议\n会议主题：巡演排期核对\n时间：12月16日（周三）15:00 - 16:00\n入会链接：https://vc.feishu.cn/j/677488009\n会议号：677 488 009\n入会密码：9984',
  },
  {
    title: 'Technical rehearsal', platform: 'Zoom', id: '267488009', url: 'https://us02web.zoom.us/j/267488009?pwd=CaseSensitive34', passcode: 'aB97',
    text: 'Join Zoom Meeting\nTopic: Technical rehearsal\nTime: Dec 16, 2026 03:00 PM - 04:00 PM Beijing, Shanghai\nhttps://us02web.zoom.us/j/267488009?pwd=CaseSensitive34\nMeeting ID: 267 488 009\nPasscode: aB97',
  },
];

test('微信粘贴腾讯、飞书、Zoom 邀请分别写入标题、会议号、链接和密码', async () => {
  for (const invite of invitations) {
    const f = await fixture({ choices: [context => {
      assert.equal(context.meetingInvitation.platform, invite.platform);
      return ['calendar.create_event', { title: '会议邀请', date: '2026-12-16', startTime: '15:00', startTimeEvidence: '15:00', notes: '猜错的密码' }];
    }] });
    const result = await f.turn(invite.platform, '帮我记到日历\n' + invite.text);
    assert.equal(result.ok, true, JSON.stringify(result));
    const [{ title, location, notes, start, end }] = f.events;
    assert.equal(f.events.length, 1);
    assert.equal(title, invite.title);
    assert.equal(location, invite.platform + ' ' + invite.id);
    assert.equal(start, '2026-12-16 15:00');
    assert.equal(end, '2026-12-16 16:00');
    assert.equal(notes, `入会链接 ${invite.url}\n密码 ${invite.passcode}`);
  }
});

test('会议号、错误日期或异地时区不能当成日程的本地时间', async () => {
  for (const attempt of [
    { date: '2026-12-17', startTime: '15:00' },
    { date: '2026-12-16', startTime: '08:00' },
    { date: '2026-12-16', startTime: '15:00', pacific: true },
  ]) {
    const { pacific, ...params } = attempt;
    const f = await fixture({ choices: [
      ['calendar.create_event', { title: 'Technical rehearsal', ...params, startTimeEvidence: params.startTime }],
      ['assistant.clarify', { missing: ['startTime'], question: '请核对当地开始时间。' }],
    ] });
    const text = pacific ? invitations[2].text.replace('Beijing, Shanghai', 'Pacific Time (US and Canada)') : invitations[2].text;
    const result = await f.turn('unsafe-clock', text);
    assert.equal(result.actionType, 'clarify', JSON.stringify(result));
    assert.ok(f.traces.some(trace => trace.code === 'INVITATION_FACTS_UNVERIFIED'));
    assert.deepEqual(f.events, []);
  }
});
