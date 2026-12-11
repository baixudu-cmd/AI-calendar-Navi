// 海外 Navi 桌面入口：通过专用 SSH forced-command 调用，复用生产业务模块且不开放网络端口。
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { handleDesktopRequest, readRequest } from './bridge-core.mjs';
import { createDayPlanService, PlanningError } from './day-plan-service.mjs';
import { createPlanReceiptStore } from './plan-receipts.mjs';

// 从独立配置定位现有服务，绝不接受客户端传来的路径或接口地址。
async function loadDependencies() {
  const config = JSON.parse(await fs.readFile(process.env.NAVI_BRIDGE_CONFIG || new URL('./bridge-config.json', import.meta.url), 'utf8'));
  process.chdir(config.runtimeRoot);
  const root = (relative) => pathToFileURL(path.join(config.runtimeRoot, relative.startsWith('src/') ? relative.replace('src/', `${config.moduleRoot}/`).replace(/\.ts$/, '.js') : relative)).href;
  const dotenv = await import(root('node_modules/dotenv/lib/main.js'));
  dotenv.config({ path: path.join(config.runtimeRoot, '.env') });
  const [{ loadConfig }, { loadAppSettings }, { createLiveFeishuCalendarAdapter }, { resolveShadowCalendarTarget }, { createLocalAddressFetch }, { createFileSeedLiteStore }, { createFileWechatReminderStore }] = await Promise.all([
    import(root('src/config/index.ts')), import(root('src/settings/index.ts')), import(root('src/calendar/feishu/live-adapter.ts')),
    import(root('src/agent-api/shadow-calendar-target.ts')), import(root('src/net/local-address-fetch.ts')),
    import(root('src/seed-lite/index.ts')), import(root('src/wechat-reminder/index.ts')),
  ]);
  const live = loadConfig();
  const settings = loadAppSettings();
  const seeds = createFileSeedLiteStore(process.env.SEED_LITE_STATE_FILE || settings.stateFiles.seedLite);
  const reminders = createFileWechatReminderStore(process.env.WECHAT_REMINDER_STATE_FILE || settings.stateFiles.wechatReminder);
  let calendar;
  // 每次桥接进程共享一个已通过主日历门禁的适配器。
  async function getCalendar() {
    if (calendar) return calendar;
    const target = resolveShadowCalendarTarget(live);
    if (!target.ok) throw new Error('服务器日历尚未就绪');
    const adapter = await createLiveFeishuCalendarAdapter({ config: { appId: live.feishuAppId, appSecret: live.feishuAppSecret, calendarId: target.calendarId, timezone: live.timezone, defaultAttendeeOpenId: live.feishuDefaultAttendeeOpenId }, fetch: createLocalAddressFetch(process.env.NAVI_OUTBOUND_LOCAL_ADDRESS, process.env.NAVI_FEISHU_RESOLVE_IP) });
    if (!adapter.ok) throw new Error('无法读取服务器日历');
    return calendar = adapter.data;
  }
  // 同一份真实快照供页面与规划使用，来源状态不含账号密钥。
  async function workspace({ startDate, endDate }) {
    const adapter = await getCalendar();
    const [events, todos, jobs] = await Promise.all([adapter.listEvents({ range: { startDate, endDate } }), seeds.list(), reminders.list()]);
    if (!events.ok) throw new Error('日历同步失败，请稍后刷新');
    return { timezone: live.timezone, range: { startDate, endDate }, calendars: [{ id: 'navi-main', provider: 'feishu', name: 'Navi 飞书日历', writable: true }], events: events.data, todos: todos.map(({ seedId, title, targetDate, reminderAt, status }) => ({ id: seedId, title, targetDate, reminderAt, status: status || 'active' })), reminders: jobs.filter(j => j.status !== 'sent').map(({ jobId, title, dueAt, start, status, leadMinutes }) => ({ id: jobId, title, dueAt, start, status, leadMinutes })) };
  }
  // 请求始终发到配置中的本机服务，secret 只存在服务器进程内。
  async function service(method, body) {
    const response = await fetch(config.shadowUrl, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, secret: live.wechatEntrySecret }) } : {}), signal: AbortSignal.timeout(config.timeoutMs) });
    if (method === 'GET') return response.status === 405;
    if (!response.ok) throw new Error('Navi 暂时无法接收消息');
    return response.json();
  }
  const [{ createOpenAICompatibleTransport }, { handleCalendarAgentRequest }, { createShortTermStateStore }] = await Promise.all([
    import(root('src/decision/model/index.ts')), import(root('src/agent-api/index.ts')), import(root('src/state/index.ts')),
  ]);
  const modelTransport = createOpenAICompatibleTransport({ baseUrl: live.modelBaseUrl, apiKey: live.modelApiKey, timeoutMs: config.planModelTimeoutMs, fallbackModel: process.env.MODEL_FALLBACK_NAME, fetch: createLocalAddressFetch(process.env.NAVI_OUTBOUND_LOCAL_ADDRESS, process.env.NAVI_MODEL_RESOLVE_IP) });
  const planner = createDayPlanService({
    workspace, signingKey: await fs.readFile(config.planKeyFile), ttlMs: config.planTtlMs,
    now: () => new Date().toISOString(), receipts: createPlanReceiptStore(config.planReceiptDirectory),
    extract: async messages => (await modelTransport({ model: live.modelName, messages })).content,
    // 方案已通过合同和用户确认，不再次让模型改写。现有执行器仍核对冲突并登记微信提醒。
    execute: async (item, planId) => {
      const event = { title: item.title, date: item.date, startTime: item.startTime, endTime: item.endTime, ...(item.sourceId ? { sourceIds: [item.sourceId] } : {}) };
      const result = await handleCalendarAgentRequest({ text: `确认计划 ${item.date} ${item.startTime} ${item.title}`, requestId: `plan_${planId}_${item.taskId}`, messageId: `plan_${planId}_${item.taskId}`, state: createShortTermStateStore(), decisionClient: { decide: async () => ({ type: 'create_event', event }) }, calendar: await getCalendar(), seedStore: seeds, wechatReminderStore: reminders, defaultWechatReminderLeadMinutes: settings.reminders.wechatLeadMinutes, timezone: live.timezone, now: new Date().toISOString() });
      return { ...result, ok: result.ok && result.actionType === 'create_event' };
    },
  });
  return {
    planner, workspace,
    health: () => service('GET'),
    chat: (body) => service('POST', body),
    // 按按钮明确选中的标识调用已有状态存储，不让模型猜测目标。
    todo: async ({ seedId, operation }) => {
      const items = await seeds.list();
      if (!items.some(item => item.seedId === seedId)) throw new Error('待办已经变化，请刷新');
      if (operation === 'complete') await seeds.complete([seedId]);
      else await seeds.update([seedId], { status: operation === 'shelve' ? 'shelved' : 'active' });
      return { ok: true, reply: operation === 'complete' ? '已完成' : operation === 'shelve' ? '已放入搁置区' : '已恢复到待推进' };
    },
  };
}

// 所有失败返回固定错误，不把环境变量、路径或后端凭据回传给桌面。
try {
  const request = await readRequest(process.stdin);
  const result = await handleDesktopRequest(request, await loadDependencies());
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: error instanceof PlanningError ? error.message : 'Navi 请求未完成，请检查连接；若刚才提交了日程，请先刷新核对。' }));
  process.exitCode = 1;
}
