// 独立 Navi 桌面业务入口；只使用专属状态、密钥和连接器，不读取原 Navi 运行目录。
import path from 'node:path';
import { validatePreference } from '../business-scope.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { createCalendarConnector, parseICalendar, exportICalendar, startMicrosoftDeviceLogin, pollMicrosoftDeviceLogin } from '../calendar-connectors/index.mjs';
import { createPlanReceiptStore } from '../plan-receipts.mjs';
import { openState, text, dateRange } from './state.mjs';
import { validateEvent, issueDraft, commitEvents } from './events.mjs';
import { chatRequest, validateTodo, commitTodos } from './chat.mjs';
import { planningRequest } from './planning.mjs';
import { createChatHistory } from './history.mjs';

// 公开编号使用摘要，公共订阅地址或 CalDAV 路径中的令牌不会出现在界面状态。
function opaqueId(value) { return createHash('sha256').update(String(value)).digest('hex').slice(0, 24); }
// 连接器的资源地址和远端编号只放入凭据存储，不保存在公开状态。
function publicCalendar(calendar, account) {
  if (!calendar || typeof calendar.id !== 'string' || !calendar.id) throw new Error('日历服务没有返回日历编号');
  return { id: `${account.id}:${opaqueId(calendar.id)}`, accountId: account.id, provider: account.provider, name: text(calendar.name || '日历', '日历名称', 500), writable: calendar.writable === true };
}
// 限定接入方式并创建本工作区自己的账户编号。
function accountInput(input) {
  if (!['feishu', 'microsoft', 'caldav', 'ics'].includes(input.provider)) throw new Error('暂不支持该日历类型');
  if (!input.credentials || typeof input.credentials !== 'object' || Array.isArray(input.credentials)) throw new Error('缺少账户授权信息');
  return { id: randomUUID(), provider: input.provider, name: text(input.name || ({ feishu: '飞书', microsoft: '微软日历', caldav: 'iCloud / CalDAV', ics: '公共日历' }[input.provider]), '账户名称', 200), status: 'connected' };
}
// 日历同步只返回界面和规划所需字段，不转发上游响应头和私有资源地址。
function publicEvent(event, calendar) {
  const fields = ['title', 'start', 'end', 'allDay', 'timezone', 'location', 'notes', 'reminderMinutes', 'recurrence', 'busy'];
  return { ...Object.fromEntries(fields.filter(key => event[key] !== undefined).map(key => [key, event[key]])), id: `${calendar.id}:${opaqueId(event.id)}`, calendarId: calendar.id, accountId: calendar.accountId, provider: calendar.provider };
}

// 创建独立服务；宿主负责加密凭据，模型和连接器均可注入测试实现。
export async function createWorkspaceRuntime({ directory, secretStore, model, connectorFactory = createCalendarConnector, timezone = 'Asia/Shanghai', microsoftStart = startMicrosoftDeviceLogin, microsoftPoll = pollMicrosoftDeviceLogin }) {
  if (!secretStore || typeof secretStore.get !== 'function' || typeof secretStore.set !== 'function') throw new Error('宿主必须提供独立凭据存储');
  const storage = await openState(directory, timezone);
  const { state, save, signingKey } = storage;
  const receipts = createPlanReceiptStore(path.join(storage.directory, 'receipts'));
  let pending = Promise.resolve();
  // 转换器在连接器边界内还原远端资源，外部始终使用不含私有地址的编号。
  const remoteCalendar = calendar => ({ ...calendar });
  // 刷新令牌继续保存到同一个独立密钥槽，并保留日历资源映射。
  const connectorFor = async accountId => {
    const account = state.accounts.find(item => item.id === accountId);
    if (!account) throw new Error('日历账户不存在');
    const credentials = await secretStore.get(`account:${account.id}`);
    if (!credentials) throw new Error(`账户 ${account.name} 缺少授权信息，请重新连接`);
    const connector = connectorFactory({ ...account, credentials }, { credentialsChanged: updated => secretStore.set(`account:${account.id}`, { ...credentials, ...updated }) });
    const source = options => {
      const remote = credentials._calendarSources?.[options.calendar.id];
      if (!remote) throw new Error('日历来源信息缺失，请重新连接账户');
      return { ...options, calendar: { ...options.calendar, ...remote } };
    };
    return { discover: () => connector.discover(), list: options => connector.list(source(options)), create: options => connector.create(source(options)) };
  };
  // 必须明确选中一个可写日历；签名中的目标不会随默认日历更改。
  const resolveTarget = id => {
    const calendar = state.calendars.find(item => item.id === (id || state.preferences.defaultCalendarId));
    if (!calendar) throw new Error('请先选择默认写入日历');
    if (!calendar.writable || calendar.provider === 'ics') throw new Error('这个日历只读，请选择可写日历');
    return calendar;
  };
  // 单个来源失败时保留错误；调用方能够区分空日历和无法读取。
  const workspace = async input => {
    const range = dateRange(input), events = [], sourceErrors = [];
    for (const account of state.accounts) {
      try {
        const connector = await connectorFor(account.id);
        for (const calendar of state.calendars.filter(item => item.accountId === account.id)) {
          try {
            const listed = await connector.list({ calendar, ...range, timezone });
            if (!Array.isArray(listed)) throw new Error('日历服务返回格式无效');
            events.push(...listed.map(event => publicEvent(event, calendar)));
          } catch (error) { sourceErrors.push({ accountId: account.id, calendarId: calendar.id, message: error.message }); }
        }
      } catch (error) { sourceErrors.push({ accountId: account.id, message: error.message }); }
    }
    return { ok: true, timezone, range: { startDate: input.startDate, endDate: input.endDate }, events, calendars: state.calendars, todos: state.todos, sourceErrors, complete: sourceErrors.length === 0, syncedAt: new Date().toISOString() };
  };
  // 预览只签发经过验证的日程，不调用任何上游写入接口。
  const previewEvent = async input => {
    const calendar = resolveTarget(input.calendarId);
    return issueDraft('event', { calendarId: calendar.id, event: validateEvent(input.event, timezone) }, signingKey);
  };
  // 先检查真实可见日历，授权失败时不创建假账户。
  const connect = async input => {
    const account = accountInput(input);
    let credentials = input.credentials;
    const connector = connectorFactory({ ...account, credentials }, { credentialsChanged: updated => { credentials = updated; } });
    const discovered = await connector.discover();
    if (!Array.isArray(discovered) || !discovered.length || discovered.length > 100) throw new Error('账户没有返回可用日历');
    const calendars = discovered.map(calendar => publicCalendar(calendar, account));
    if (new Set(calendars.map(calendar => calendar.id)).size !== calendars.length) throw new Error('账户返回了重复日历编号');
    const sources = Object.fromEntries(discovered.map((calendar, index) => [calendars[index].id, { id: calendar.id, ...(calendar.url ? { url: calendar.url } : {}) }]));
    await secretStore.set(`account:${account.id}`, { ...credentials, _calendarSources: sources });
    state.accounts.push(account); state.calendars.push(...calendars); await save();
    return { ok: true, account, calendars, reply: `已连接 ${account.name}。请选择默认写入日历。` };
  };
  const history = createChatHistory({ state, save, directory: storage.directory, timezone });
  const deps = { state, save, signingKey, receipts, timezone, model, connectorFor, resolveTarget, workspace, previewEvent, remoteCalendar, history };
  // 公共请求统一使用 action/input，保留旧式顶层参数用于开发脚本。
  async function handle({ action, input = {}, ...legacy }) {
    input = Object.keys(input).length ? input : legacy;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请求内容无效');
    switch (action) {
      case 'status': return { ok: true, timezone, profile: {...state.profile,requiresReview:Boolean(state.profile.instructions)&&state.profile.scopeVersion!==1}, memories: state.memories.map(item=>({...item,requiresReview:item.scopeVersion!==1})), groups: state.groups, todos: state.todos, accounts: state.accounts, calendars: state.calendars, preferences: state.preferences, models: typeof model?.models === 'function' ? model.models() : { fast: typeof model === 'function', thinking: typeof model === 'function' }, isolation: { independent: true } };
      case 'account_connect': return connect(input);
      case 'account_microsoft_start': {
        const credentials = { clientId: text(input.clientId, '微软应用编号', 200), tenant: input.tenant || 'common' };
        const login = await microsoftStart(credentials), loginId = randomUUID();
        await secretStore.set(`login:${loginId}`, { ...credentials, deviceCode: login.deviceCode, expiresAt: Date.now() + login.expiresIn * 1000, name: input.name });
        return { ok: true, loginId, userCode: login.userCode, verificationUri: login.verificationUri, expiresIn: login.expiresIn, interval: login.interval, message: login.message };
      }
      case 'account_microsoft_poll': {
        const login = await secretStore.get(`login:${text(input.loginId, '登录编号', 100)}`);
        if (login?.completed) return login.completed;
        if (!login || login.expiresAt < Date.now()) throw new Error('微软登录已过期，请重新开始');
        const result = await microsoftPoll(login);
        if (result.status !== 'complete') return { ok: true, ...result };
        const completed = { ...await connect({ provider: 'microsoft', name: login.name, credentials: result.credentials }), status: 'complete' };
        await secretStore.set(`login:${input.loginId}`, { ...login, completed });
        return completed;
      }
      case 'preferences_save': {
        const next = { ...state.preferences };
        if (input.defaultCalendarId !== undefined) next.defaultCalendarId = resolveTarget(input.defaultCalendarId).id;
        if (input.inputMode !== undefined) { if (!['draft', 'direct', 'raw'].includes(input.inputMode)) throw new Error('输入方式无效'); next.inputMode = input.inputMode; }
        if (input.grouping !== undefined) { if (!['list', 'priority', 'due'].includes(input.grouping)) throw new Error('分组方式无效'); next.grouping = input.grouping; }
        state.preferences = next; await save(); return { ok: true, preferences: next };
      }
      case 'profile_save': {
        if (input.instructions?.trim()) await validatePreference(input.instructions, model);
        state.profile = { scopeVersion: 1, name: text(input.name ?? state.profile.name, '助手名称', 100), instructions: text(input.instructions ?? state.profile.instructions, '偏好说明', 8000, true) };
        await save(); return { ok: true, profile: state.profile };
      }
      case 'memory_save': {
        const memory = input.id ? state.memories.find(item => item.id === input.id) : null;
        if (input.id && !memory) throw new Error('记忆不存在');
        if (input.text !== undefined) await validatePreference(input.text, model);
        const update = { scopeVersion: input.text !== undefined ? 1 : memory?.scopeVersion, id: memory?.id || randomUUID(), text: text(input.text ?? memory?.text, '记忆内容', 3000), enabled: input.enabled ?? memory?.enabled ?? true };
        if (typeof update.enabled !== 'boolean') throw new Error('记忆状态无效');
        if (memory) Object.assign(memory, update); else state.memories.push(update);
        await save(); return { ok: true, memory: update };
      }
      case 'group_save': {
        const name = text(input.name, '分组名称', 100);
        let group = input.id ? state.groups.find(item => item.id === input.id) : null;
        if (input.id && !group) throw new Error('待办分组不存在');
        if (group) group.name = name; else { group = { id: randomUUID(), name }; state.groups.push(group); }
        await save(); return { ok: true, group };
      }
      case 'todo_save': {
        const todo = validateTodo(input, state);
        if (!input.messageId) { state.todos.push(todo); await save(); return { ok: true, todo }; }
        const started = await history.begin({ ...input, text: todo.title, focus: 'todo', mode: 'auto' });
        if (started.duplicate) return started.duplicate;
        state.todos.push(todo);
        return history.complete(started, { ok: true, todo, todos: [todo], reply: '已保存 1 项待办。' });
      }
      case 'todo_update': {
        const old = state.todos.find(item => item.id === input.id);
        if (!old) throw new Error('待办不存在');
        const todo = validateTodo(input, state, old);
        if (input.status !== undefined) { if (!['active', 'completed', 'archived'].includes(input.status)) throw new Error('待办状态无效'); todo.status = input.status; }
        Object.assign(old, todo); await save(); return { ok: true, todo };
      }
      case 'todo_commit': return commitTodos(input, deps);
      case 'workspace': return workspace(input);
      case 'event_preview': return previewEvent(input);
      case 'event_commit': return commitEvents({ input, kind: 'event', key: signingKey, receipts, resolveTarget, remoteCalendar, connectorFor });
      case 'ics_preview': {
        const raw = text(input.text, '日历文件', 2 * 1024 * 1024), calendar = resolveTarget(input.calendarId);
        let events;
        try {
          const parsed = await parseICalendar(raw, { timezone });
          if (parsed.some(event => event.recurrence || event.recurrenceId)) throw new Error('这个文件包含重复日程，请先导出单次日程');
          events = parsed.map(event => validateEvent(event, timezone));
        } catch (error) { return { ok: false, error: error.message, errors: [error.message], events: [], reply: `文件尚未写入：${error.message}` }; }
        if (!events.length || events.length > 200) throw new Error('每次需要导入 1 到 200 项日程');
        return { ...issueDraft('ics', { calendarId: calendar.id, events }, signingKey), errors: [] };
      }
      case 'ics_commit': return commitEvents({ input, kind: 'ics', key: signingKey, receipts, resolveTarget, remoteCalendar, connectorFor });
      case 'ics_export': {
        const result = await workspace(input);
        const events = input.calendarId ? result.events.filter(event => event.calendarId === input.calendarId) : result.events;
        if (input.calendarId && !state.calendars.some(calendar => calendar.id === input.calendarId)) throw new Error('日历不存在');
        if (result.sourceErrors.length) throw new Error('部分日历读取失败，暂时不能导出完整文件');
        return { ok: true, text: await exportICalendar(events), filename: `Navi-${input.startDate}-${input.endDate}.ics`, count: events.length };
      }
      case 'plan': case 'plan_edit': case 'plan_commit': return planningRequest(action, input, deps);
      case 'chat_history': return history.list(input);
      case 'chat_import': return history.import(input);
      case 'chat': return chatRequest(input, deps);
      default: throw new Error('不支持此桌面服务操作');
    }
  }
  return {
    // 串行处理保护文件状态和一次性确认，业务错误保留明确提示。
    request(request) {
      // 只读状态和历史取内存快照，不等待模型；日历读取同样不修改业务状态。
      if (['status','chat_history','workspace'].includes(request.action)) return Promise.resolve().then(() => handle(request)).then(structuredClone, () => ({ok:false,reply:'暂时无法读取，请稍后再试。'}));
      const work = pending.then(async () => { try { return structuredClone(await handle(request)); } catch (error) { return { ok: false, error: error.message, reply: error.message }; } });
      pending = work.catch(() => {}); return work;
    },
  };
}
