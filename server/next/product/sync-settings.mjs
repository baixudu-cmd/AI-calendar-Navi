// 本人的同步设置只投影前端需要的字段，复用现有镜像引擎，不向模型开放账户或同步控制。
import { normalizeScope } from '../persistence/shared.mjs';
import { pairInput, pairCalendars, identifier, rollingWindow, windowRange } from '../sync/contracts.mjs';

const ERROR_MESSAGES = {
  ACCOUNT_PAUSED: 'Navi 已暂停，请先恢复使用。',
  INVALID_PAIR: '请选择两个日历和有效的日期范围。', INVALID_ID: '同步记录编号无效，请重新打开页面。',
  UNSUPPORTED_PAIR: '请选择自己可读写的飞书和 CalDAV 日历。', CALENDAR_ALREADY_PAIRED: '其中一个日历已经有同步配对，请查看原配对。',
  CONFIRMATION_REQUIRED: '请先查看最新预览，再确认开启同步。', PREVIEW_CHANGED: '日历内容变了，请刷新预览后再确认。',
  CONFLICT_CHANGED: '这项日程又有变化，请重新查看双方内容。', NOT_IDENTICAL: '两项内容还不相同，暂时不能关联。',
  ALREADY_LINKED: '其中一项已经关联了其他日程，请刷新页面。', NOT_FOUND: '没有找到这组同步，请重新打开页面。',
  NOT_ACTIVE: '这组同步尚未开启或已经暂停。', ALREADY_CONFIRMED: '这组同步已经开启，后续可以暂停或恢复。',
  WRITE_RESULT_UNVERIFIED: '上次操作的结果还需要核对，我没有再次提交。', NOT_PENDING: '这项操作已经完成核对，请刷新页面。',
  SYNC_BUSY: '系统正在核对这组日历，请稍后再试。', SYNC_LIMIT: '同步记录较多，请缩小范围后再试。',
  INCOMPLETE_READ: '日历暂时没有读全，这次没有开始复制。', INVALID_INVENTORY: '日历来源暂时无法核对，这次没有开始复制。',
  CONNECTION_FAILED: '日历暂时连不上，请稍后重新核对。', AUTH_REQUIRED: '日历授权需要重新连接。', ACCOUNT_REVOKED: '日历账户已断开，请重新连接。',
  READ_ONLY: '日历当前没有写入权限，请重新选择。', UNSUPPORTED_EVENT: '这项日程暂不支持自动复制。',
};
const ISSUE_MESSAGES = {
  UNSUPPORTED_ALL_DAY: '全天日程暂不自动复制。', UNSUPPORTED_RECURRENCE: '重复日程暂不自动复制。',
  END_REQUIRED: '这项日程还没有结束时间。', UNSUPPORTED_TIME: '这项日程的起止时间暂不支持自动复制。',
  UNSUPPORTED_FIELD: '这项日程的文字超出当前同步范围。', ABSENCE_UNVERIFIED: '暂时无法确认日程是否还在，我没有传播删除。',
  VERSION_CONFLICT: '日程已变化，需要重新核对。', STALE_WRITE: '这次没有提交，重新核对后可以继续。',
};
const CONFLICT_MESSAGES = {
  possible_duplicate: '两边有相同内容，请选择关联还是分别保留。', both_changed: '两边都改过这项日程，请选择采用哪一边。',
  delete_vs_change: '一边删除了日程，另一边又有修改，请选择保留哪一边。', write_rejected: '上次修改没有提交，请核对双方内容后再选择。',
};

export class SyncSettingsError extends Error {
  // 公开错误使用固定文案，不能包含上游正文或凭据。
  constructor(code, message) { super(message); this.name = 'SyncSettingsError'; this.code = code; }
}
// 只接受本操作的普通字段，防止公开请求夹带可信身份或任意设置。
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.keys(value).some(key => !allowed.includes(key))) throw new SyncSettingsError('INVALID_INPUT', '同步设置参数无效。');
}
// 投影只保留有界文本，业务说明可以换行，控制字符不能进入页面。
function text(value, maximum = 2000) { return typeof value === 'string' ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, maximum) : undefined; }
// 计数必须是有效非负整数，未知值保持空而不是伪造零。
function count(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
// 来源时间转为明确的UTC时刻，由页面按日历时区展示。
function instant(value) { const date = typeof value === 'number' || typeof value === 'string' ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined; }
// 窗口只公开日期，不透传额外的后台字段。
function rangeView(value) { return value && /^\d{4}-\d{2}-\d{2}$/.test(value.startDate) && /^\d{4}-\d{2}-\d{2}$/.test(value.endDate) ? { startDate: value.startDate, endDate: value.endDate } : null; }
// 只向页面提供已知原因和固定说明，错误码里不能夹带自由正文。
function issueView(value) {
  const code = Object.hasOwn(ISSUE_MESSAGES, value?.code) ? value.code : 'UNSUPPORTED_EVENT';
  return { code, message: ISSUE_MESSAGES[code] || '这项日程暂不支持自动复制。', ...(['left', 'right'].includes(value?.side) ? { side: value.side } : {}), ...(text(value?.eventId, 300) ? { eventId: text(value.eventId, 300) } : {}) };
}
// 操作统计仅包含计数，不返回供应商回执、请求号或资源地址。
function resultView(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const key of ['writes', 'conflicts', 'uncertain', 'blocked', 'deferred']) if (count(value[key]) !== null) out[key] = value[key];
  if (typeof value.resolved === 'boolean') out.resolved = value.resolved;
  if (Object.hasOwn(ERROR_MESSAGES, value.reason) || value.reason === 'REQUEST_PROOF_REQUIRED') out.reason = value.reason;
  if (text(value.conflictId, 100)) out.conflictId = text(value.conflictId, 100);
  out.issues = Array.isArray(value.issues) ? value.issues.slice(0, 100).map(issueView) : [];
  return out;
}
// 冲突内容来自已存业务快照，页面不接触版本指纹、授权或任意源对象。
function eventView(value) {
  if (!value || value.error) return { unavailable: true };
  if (value.absent === true) return { absent: true };
  const event = value.value;
  if (!event || typeof event !== 'object') return { unavailable: true };
  const out = {};
  for (const key of ['title', 'location', 'notes']) if (text(event[key]) !== undefined) out[key] = text(event[key]);
  for (const key of ['start', 'end']) { if(event.allDay===true&&/^\d{4}-\d{2}-\d{2}$/.test(event[key]))out[key]=event[key];else if(instant(event[key]))out[key]=instant(event[key]); }
  if(event.allDay===true)out.allDay=true;
  if(event.recurrence&&text(event.recurrence.rule,4096)){out.recurrence={rule:text(event.recurrence.rule,4096)};out.exceptions=(Array.isArray(event.exceptions)?event.exceptions:[]).slice(0,500).map(row=>({recurrenceId:/^\d{4}-\d{2}-\d{2}$/.test(row.recurrenceId)?row.recurrenceId:instant(row.recurrenceId),...(row.cancelled?{cancelled:true}:eventView({value:row}))}));}
  if (text(value.id, 300)) out.id = text(value.id, 300);
  return out;
}
// 未关闭的冲突才进入选择入口，旧记录不会继续挂在页面上。
function conflictView(value) {
  identifier(value.id);
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) throw new SyncSettingsError('SYNC_RECORD_INVALID', '同步记录暂时无法核对。');
  const kind = Object.hasOwn(CONFLICT_MESSAGES, value.kind) ? value.kind : 'changed';
  return { id: value.id, revision: value.revision, kind, message: CONFLICT_MESSAGES[kind] || '双方内容需要核对，请选择采用哪一边。', left: eventView(value.left), right: eventView(value.right), choices: kind === 'possible_duplicate' ? ['link', 'keep_both', 'left', 'right'] : ['left', 'right', 'keep_both'] };
}
// 本人才能读取或修改同步设置；是否允许启用由服务器配置决定，不能由页面传入。
export function createSyncSettingsService({ repository, calendars, sync, authorize, assertActive, clock = Date.now, allowEnable = false } = {}) {
  if (!repository?.read || !calendars?.listCalendars || typeof authorize !== 'function' || typeof clock !== 'function' || assertActive !== undefined && typeof assertActive !== 'function' || typeof allowEnable !== 'boolean' || sync && ['list', 'status', 'preview', 'refreshPreview', 'confirm', 'pause', 'resume', 'resolveConflict', 'reconcile'].some(name => typeof sync[name] !== 'function')) throw new SyncSettingsError('INVALID_CONFIGURATION', '同步设置服务尚未接通。');
  // 每次调用重新核对宿主传入的本人身份，不能沿用打开页面时的旧资格。
  async function actor(scope, context) {
    fields(scope, ['tenantId', 'userId']); const owned = normalizeScope(scope);
    try { if (await authorize(owned, context) === false) throw Error(); }
    catch { throw new SyncSettingsError('SYNC_UNAUTHORIZED', '请重新打开微信里的日历连接页面。'); }
    return owned;
  }
  // 暂停时允许查看和停止同步，但不能开启或提交新的复制选择。
  async function active(scope, context) {
    if (assertActive) { if (await assertActive(scope, context) === false) throw new SyncSettingsError('ACCOUNT_PAUSED', 'Navi 已暂停，请先恢复使用。'); }
    else if ((await repository.read(scope, 'product_account', 'self'))?.data.status === 'paused') throw new SyncSettingsError('ACCOUNT_PAUSED', 'Navi 已暂停，请先恢复使用。');
  }
  // 没有装配引擎时明确告知，不能让一个空列表伪装成可同步。
  function available() { if (!sync) throw new SyncSettingsError('SYNC_UNAVAILABLE', '日历同步还没有开启。'); }
  // 生产开关与用户确认分别核对，用户的确认不能绕过服务器尚未开放的功能。
  function enabling() { if (!allowEnable) throw new SyncSettingsError('SYNC_ENABLE_DISABLED', '目前可以查看复制预览，自动复制还没有开放。'); }
  // 日历名称和可写状态优先使用当前目录，失效目录保持可见以便用户暂停配对。
  function sideView(side, directories) {
    const current = directories.find(item => item.id === side?.calendarId), provider = ['feishu', 'caldav'].includes(current?.provider || side?.provider) ? current?.provider || side?.provider : 'unknown';
    return { calendarId: side?.calendarId, ...(current?.accountId ? { accountId: current.accountId } : {}), name: text(current?.name || side?.name, 120) || (provider === 'feishu' ? '飞书日历' : provider === 'caldav' ? 'CalDAV 日历' : '已断开的日历'), provider, ...(text(current?.timezone || side?.timezone, 100) ? { timezone: text(current?.timezone || side?.timezone, 100) } : {}), available: Boolean(current), writable: current?.writable === true };
  }
  // 状态依据真实记录选择，尚未运行时不说同步正常，历史成功不代表当前授权健康。
  function stateView(pair, details, now, sides) {
    if (pair.state === 'preview') return { state: pair.expiresAt <= now ? 'preview_expired' : 'preview', message: pair.expiresAt <= now ? '预览已过期，请刷新后再确认。' : '还没有开启复制，你可以先核对这份预览。' };
    if (details.operations.some(row => ['inflight', 'uncertain'].includes(row.state))) return { state: 'uncertain', message: '上次操作的结果还需要核对，我没有再次复制。' };
    const conflicts = details.conflicts.filter(row => row.state === 'open').length;
    if (conflicts) return { state: 'conflict', message: `有 ${conflicts} 项需要你选择采用哪一边。` };
    if (!sides.every(side => side.available && side.writable)) return { state: 'source_unavailable', message: '其中一个日历已断开或没有写入权限，请重新连接。' };
    if (pair.state === 'paused') return { state: 'paused', message: '这组同步已暂停，已有日程保持原样。' };
    if (pair.lastResult?.blocked) return { state: 'source_unavailable', message: '部分日程的来源暂时无法核对，我先保留了原记录。' };
    if (!pair.lastRunAt) return { state: 'waiting', message: '配对已确认，正在等待首次同步。' };
    if (now - pair.lastRunAt > 180000) return { state: 'stale', message: '上次同步已经完成，当前状态还需要再次核对。' };
    return { state: 'current', message: '最近一次同步已完成。' };
  }
  // 页面只拿到必要业务字段与编号，完整映射和原始请求留在服务端。
  function pairView(pair, details, directories) {
    const now = clock(); if (!Number.isSafeInteger(now) || now < 0) throw new SyncSettingsError('INVALID_CLOCK', '同步服务时钟无效。');
    const summary = pair.state === 'preview' ? pair.summary : pair.lastSummary || pair.summary;
    const unsupported = Array.isArray(summary?.unsupported) ? summary.unsupported : [], unsupportedCount = count(summary?.unsupportedCount) ?? unsupported.length;
    const selectedWindow = pair.window ? rollingWindow(pair.window) : null;
    const left = sideView(pair.left, directories), right = sideView(pair.right, directories), open = details.conflicts.filter(row => row.state === 'open'), operations = details.operations.filter(row => ['inflight', 'uncertain'].includes(row.state));
    const value = { pairId: pair.pairId, state: pair.state, ...(text(pair.name, 120) ? { name: text(pair.name, 120) } : {}), left, right, range: rangeView(pair.range), ...(selectedWindow ? { window: selectedWindow, effectiveRange: pair.state === 'preview' ? rangeView(pair.range) : windowRange(selectedWindow, now) } : { effectiveRange: rangeView(pair.range) }), ...(pair.lastRange ? { lastRange: rangeView(pair.lastRange) } : {}), previewExpired: pair.state === 'preview' && pair.expiresAt <= now, summary: { wholeSeries: {left:count(summary?.wholeSeries?.left)||0,right:count(summary?.wholeSeries?.right)||0}, supported: { left: count(summary?.supported?.left), right: count(summary?.supported?.right) }, unsupported: unsupported.slice(0, 100).map(issueView), unsupportedCount, hasMoreUnsupported: unsupportedCount > 100, unsupportedByCode: Object.fromEntries(Object.keys(ISSUE_MESSAGES).map(code => [code, count(summary?.unsupportedByCode?.[code]) ?? unsupported.filter(item => item.code === code).length]).filter(([, amount]) => amount > 0)), possibleDuplicates: (summary?.possibleDuplicates || []).slice(0, 100).map(item => ({ leftId: text(item.leftId, 300), rightId: text(item.rightId, 300) })) }, status: stateView(pair, details, now, [left, right]), conflicts: open.slice(0, 100).map(conflictView), conflictCount: open.length, hasMoreConflicts: open.length > 100, pendingOperations: operations.slice(0, 100).map(row => ({ id: row.id, kind: ['create', 'update', 'delete'].includes(row.kind) ? row.kind : 'unknown', state: row.state, message: row.kind === 'create' ? '需要先确认上次是否已经创建，我没有重复提交。' : '需要先核对上次修改的实际结果。' })), pendingOperationCount: operations.length };
    for (const key of ['previewVersion']) if (text(pair[key], 100)) value[key] = text(pair[key], 100);
    for (const key of ['expiresAt', 'confirmedAt', 'lastRunAt']) if (count(pair[key]) !== null) value[key] = pair[key];
    if (pair.lastResult) value.lastResult = resultView(pair.lastResult);
    return value;
  }
  // 精确读取本人配对；引擎每次仍按自己的仓库和修订号核验来源。
  async function readPair(scope, pairId, directories) {
    identifier(pairId); const details = await sync.status(scope, pairId);
    if (!details?.pair || details.pair.pairId !== pairId || !Array.isArray(details.conflicts) || !Array.isArray(details.operations)) throw new SyncSettingsError('SYNC_RECORD_INVALID', '同步记录暂时无法核对。');
    return pairView(details.pair, details, directories || await calendars.listCalendars(scope));
  }
  // 状态页不探测真实日历，不会因为打开页面而开始复制。
  async function view(scope, context = {}) {
    const owned = await actor(scope, context), at = clock();
    if (!sync) return { available: false, canPreview: false, canEnable: false, pairs: [], message: '日历同步还没有开启。', observedAt: at };
    let paused = false; try { await active(owned, context); } catch (error) { if (error.code !== 'ACCOUNT_PAUSED') throw error; paused = true; }
    const directories = await calendars.listCalendars(owned), rows = await sync.list(owned);
    if (!Array.isArray(directories) || !Array.isArray(rows) || rows.length > 200) throw new SyncSettingsError('SYNC_LIST_UNAVAILABLE', '同步列表暂时无法读取。');
    const pairs = [];
    for (const row of rows) {
      try { pairs.push(await readPair(owned, row.pairId, directories)); }
      catch {
        identifier(row.pairId);
        pairs.push({ pairId: row.pairId, state: ['preview', 'active', 'paused'].includes(row.state) ? row.state : 'unavailable', left: sideView(row.left, directories), right: sideView(row.right, directories), range: rangeView(row.range), status: { state: 'unavailable', message: '这组同步的记录暂时无法读取，请稍后再试。' }, conflicts: [], conflictCount: null, pendingOperations: [], pendingOperationCount: null, detailsUnavailable: true });
      }
    }
    return { available: true, canPreview: !paused, canEnable: allowEnable && !paused, accountPaused: paused, pairs, message: pairs.some(pair => pair.detailsUnavailable) ? '部分同步记录暂时无法读取，其他配对仍可查看。' : pairs.length ? '' : '你还没有设置双向复制。', observedAt: at };
  }
  // 预览只读取明确的两个可写目录，不进行任何外部写入。
  async function preview(scope, input, context = {}) {
    const owned = await actor(scope, context); available(); await active(owned, context); const clean = pairInput(input);
    const directories = await calendars.listCalendars(owned); pairCalendars(directories, clean);
    const created = await sync.preview(owned, clean); return readPair(owned, created.pairId, directories);
  }
  // 所有后续操作使用固定字段，确认与冲突处理不重新推导对象编号。
  async function mutate(scope, input, context, name, allowed, requiresEnable = false, requiresActive = true) {
    const owned = await actor(scope, context); available(); fields(input, allowed); identifier(input.pairId);
    if (requiresActive) await active(owned, context); if (requiresEnable) enabling();
    let result;
    if (name === 'confirm') result = await sync.confirm(owned, input.pairId, { previewVersion: input.previewVersion, confirmed: input.confirmed });
    else if (name === 'resolveConflict') { identifier(input.conflictId); result = await sync.resolveConflict(owned, input.pairId, input.conflictId, { revision: input.revision, choice: input.choice, confirmed: input.confirmed }); }
    else if (name === 'reconcile') { identifier(input.operationId); result = await sync.reconcile(owned, input.pairId, input.operationId); }
    else result = await sync[name](owned, input.pairId);
    return { pair: await readPair(owned, input.pairId), ...(resultView(result) ? { result: resultView(result) } : {}) };
  }
  // 设置入口只返回固定公共错误，未知异常不能携带供应商正文离开服务端。
  function safe(method) { return async (...args) => { try { return await method(...args); } catch (error) { if (error instanceof SyncSettingsError) throw error; const code = Object.hasOwn(ERROR_MESSAGES, error?.code) ? error.code : 'SYNC_SETTINGS_UNAVAILABLE'; throw new SyncSettingsError(code, ERROR_MESSAGES[code] || '同步设置暂时没有完成，请稍后重新核对。'); } }; }
  return {
    view: safe(view), list: safe(view), preview: safe(preview),
    status: safe(async (scope, input, context = {}) => { const owned = await actor(scope, context); available(); fields(input, ['pairId']); return readPair(owned, input.pairId); }),
    refresh: safe((scope, input, context = {}) => mutate(scope, input, context, 'refreshPreview', ['pairId'])),
    confirm: safe((scope, input, context = {}) => mutate(scope, input, context, 'confirm', ['pairId', 'previewVersion', 'confirmed'], true)),
    pause: safe((scope, input, context = {}) => mutate(scope, input, context, 'pause', ['pairId'], false, false)),
    resume: safe((scope, input, context = {}) => mutate(scope, input, context, 'resume', ['pairId'], true)),
    resolveConflict: safe((scope, input, context = {}) => mutate(scope, input, context, 'resolveConflict', ['pairId', 'conflictId', 'revision', 'choice', 'confirmed'], true)),
    reconcile: safe((scope, input, context = {}) => mutate(scope, input, context, 'reconcile', ['pairId', 'operationId'])),
  };
}
