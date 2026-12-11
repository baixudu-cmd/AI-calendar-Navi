// 只读盘点旧服务的业务文件与通道归属，原文仅写入服务器受限快照，标准输出不含用户资料或凭据。
import { readFile, stat, realpath, mkdir, open, readdir, access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse } from 'dotenv';

const execute = promisify(execFile);
const PATH_KEYS = ['NAVI_SETTINGS_FILE', 'NAVI_SHORT_TERM_STATE_FILE', 'SEED_LITE_STATE_FILE', 'MEMORY_DREAM_STATE_FILE', 'WECHAT_REMINDER_STATE_FILE', 'NAVI_CONFIRMED_MEMORY_FILE', 'NAVI_SECRETARY_HISTORY_FILE', 'NAVI_BUSINESS_VOCABULARY_FILE', 'NAVI_DIRECT_JOURNAL_FILE', 'NAVI_DIRECT_ENV_FILE', 'PROACTIVE_SEED_FILE', 'PROACTIVE_STATE_FILE', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'HOME'];
const TARGET_KEYS = ['FEISHU_CALENDAR_ID', 'FEISHU_MAIN_CALENDAR_ID', 'FEISHU_TEST_CALENDAR_ID', 'PROACTIVE_WECHAT_ACCOUNT_ID', 'PROACTIVE_WECHAT_TARGET'];
const SCHEDULE_KEYS = ['PROACTIVE_LOOP_MODES', 'PROACTIVE_MORNING_TIME', 'PROACTIVE_EVENING_TIME', 'PROACTIVE_LOOP_WINDOW_MINUTES', 'PROACTIVE_LOOP_INTERVAL_SECONDS', 'TIMEZONE', 'TZ'];
const ALLOWED_KEYS = new Set([...PATH_KEYS, ...TARGET_KEYS, ...SCHEDULE_KEYS]);
const STATE_FIELDS = new Set(['active_todo', 'pending_memory', 'memory_items', 'pending_resolution', 'turn_receipts', 'pending_plan', 'conversation_context', 'last_event', 'pending_clarification', 'briefing_items', 'recent_event_items', 'pending_delete', 'pending_conflict', 'pending_schedule', 'pending_image_draft', 'seed_items', 'pending_reminder_seed_items', 'pending_schedule_seed_items', 'pending_todo_seed_items', 'shelved_seed_items']);
const SECRET_KEY = /^(?:credentials|token|secret|password|passwordHash|access_?token|refresh_?token|clientSecret|privateKey|signingKey|apiKey|authorization)$/i;

// 摘要只用于核对文件与标识是否相同，不用于认证或授予个人资料权限。
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
// 配置读取后立即只保留路径与目标字段，密钥不进入任何输出或快照。
function select(value) { return Object.fromEntries(Object.entries(value).filter(([key, entry]) => ALLOWED_KEYS.has(key) && typeof entry === 'string' && entry.trim())); }
// 停服后仍从systemd显式环境读取路径和时刻；未选中的密钥只存在于本次进程内存。
export function selectSystemdEnvironment(value = '') {
  const tokens = []; let token = '', quote = '', escaped = false;
  for (const char of value) {
    if (escaped) { if (/[xuU0-7]/.test(char)) throw Error('服务环境转义无法识别'); token += ({ n: '\n', r: '\r', t: '\t', s: ' ' })[char] ?? char; escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (quote) { if (char === quote) quote = ''; else token += char; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (/\s/.test(char)) { if (token) tokens.push(token); token = ''; } else token += char;
  }
  if (escaped || quote) throw Error('服务环境格式无法识别');
  if (token) tokens.push(token);
  return select(Object.fromEntries(tokens.map(token => { const index = token.indexOf('='); if (index < 1) throw Error('服务环境格式无法识别'); return [token.slice(0, index), token.slice(index + 1)]; })));
}
// 读取失败只记录有限分类，不能把原始系统错误带到日志。
function errorCode(error) { return /^[A-Z0-9_]{1,60}$/.test(error?.code || '') ? error.code : 'INSPECTION_FAILED'; }
// 相对业务路径始终相对旧服务工作目录，不采用盘点脚本的当前目录。
function absolute(root, value) { return path.isAbsolute(value) ? value : path.resolve(root, value); }
// 环境文件本身只记录摘要，内容不复制；选中的非密钥配置仅留在受限清单。
async function environment(filename, gaps) {
  try {
    const content = await readFile(filename, 'utf8');
    return { path: filename, exists: true, hash: hash(content), selected: select(parse(content)) };
  } catch (error) {
    if (error.code !== 'ENOENT') gaps.push({ kind: 'configuration_unreadable', path: filename, code: errorCode(error) });
    return { path: filename, exists: false, selected: {} };
  }
}

// 只读取systemd描述与进程初始环境，不重启或调用旧服务的业务入口。
async function service(name, root, gaps) {
  if (!/^[a-zA-Z0-9_.@-]{1,100}$/.test(name)) throw Error('服务名称无效');
  const result = { name, selected: {}, environmentFiles: [] };
  try {
    const { stdout } = await execute('systemctl', ['show', name, '--property=MainPID,ActiveState,WorkingDirectory,User,EnvironmentFiles,Environment'], { timeout: 5000, maxBuffer: 20000 });
    const values = Object.fromEntries(stdout.trim().split('\n').map(line => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)]; }));
    result.active = values.ActiveState === 'active'; result.pid = Number(values.MainPID) || 0;
    result.workingDirectory = values.WorkingDirectory || root;
    result.environmentFiles = [...(values.EnvironmentFiles || '').matchAll(/([^\s]+)\s+\(ignore_errors=(?:yes|no)\)/g)].map(match => match[1]);
    const fromFiles = selectSystemdEnvironment(values.Environment);
    // 停服后/proc不存在，系统账号home仍可定位同一微信登记目录。
    if (!fromFiles.HOME) { const account = await execute('getent', ['passwd', values.User || 'root'], { timeout: 5000, maxBuffer: 20000 }); const home = account.stdout.trim().split(':')[5]; if (!home || !path.isAbsolute(home)) throw Error('服务账号home无法核对'); fromFiles.HOME = home; }
    for (const filename of result.environmentFiles) Object.assign(fromFiles, (await environment(absolute(result.workingDirectory, filename), gaps)).selected);
    if (result.pid > 0) {
      const content = await readFile(`/proc/${result.pid}/environ`, 'utf8');
      const entries = content.split('\0').filter(Boolean).map(line => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)]; });
      result.selected = { ...fromFiles, ...select(Object.fromEntries(entries)) };
    } else result.selected = fromFiles;
  } catch (error) { result.inspectionError = errorCode(error); gaps.push({ kind: 'service_not_verified', service: name, code: result.inspectionError }); }
  return result;
}

// 仅导入已知纯设置定义；它读取非密钥settings，不导入CLI或启动任何模型/日历任务。
async function settings(root, env, gaps) {
  const candidates = ['dist/runtime/settings/index.js', 'dist/settings/index.js', 'dist/src/settings/index.js'];
  for (const relative of candidates) {
    const filename = path.join(root, relative);
    try { await access(filename); } catch { continue; }
    try {
      const module = await import(pathToFileURL(filename).href);
      const value = module.loadAppSettings({ cwd: root, env });
      if (!value?.stateFiles || !value.timezone) throw Error('设置结构无效');
      return { sourceModule: filename, sourceModuleHash: hash(await readFile(filename)), sourcePath: value.sourcePath, stateFiles: value.stateFiles, timezone: value.timezone };
    } catch { gaps.push({ kind: 'settings_unrecognized', path: filename }); return undefined; }
  }
  gaps.push({ kind: 'settings_module_missing' });
  return undefined;
}

// 状态文件只按数量与版本汇总，不输出事项名称、消息正文或个人习惯。
function statistics(kind, value) {
  const count = name => Array.isArray(value?.[name]) ? value[name].length : undefined;
  const summary = { version: value?.version ?? null };
  const tally = (rows, field) => {
    const totals = {};
    for (const row of rows || []) { const key = ['pending', 'sent', 'failed', 'executing', 'uncertain', 'complete', 'processing', 'reply_ready', 'active', 'revoked'].includes(row?.[field]) ? row[field] : 'other'; totals[key] = (totals[key] || 0) + 1; }
    return totals;
  };
  switch (kind) {
    case 'interaction': {
      const state = value?.state;
      return { ...summary, recognized: value?.version === 1 && Number.isSafeInteger(value.savedAt) && !!state && typeof state === 'object' && !Array.isArray(state), savedAt: Number.isSafeInteger(value.savedAt) ? value.savedAt : null, pendingKinds: Object.keys(state || {}).filter(key => STATE_FIELDS.has(key) && key.startsWith('pending_')), unknownFieldCount: Object.keys(state || {}).filter(key => !STATE_FIELDS.has(key)).length, conversationTurns: state?.conversation_context?.turns?.length || 0, conversationPending: state?.conversation_context?.pending?.length || 0, receipts: state?.turn_receipts?.length || 0, receiptStatuses: tally(state?.turn_receipts, 'status') };
    }
    case 'seedLite': return { ...summary, recognized: Array.isArray(value?.seedItems), items: count('seedItems') };
    case 'wechatReminder': return { ...summary, recognized: Array.isArray(value?.jobs) && (value.recurringSeries === undefined || Array.isArray(value.recurringSeries)), jobs: count('jobs'), templates: count('recurringSeries') || 0, statuses: tally(value?.jobs, 'status'), uncertain: (value?.jobs || []).filter(job => job?.deliveryUncertain === true).length };
    case 'memoryDream': return { ...summary, recognized: ['observations', 'entries', 'dreamRuns'].every(name => Array.isArray(value?.[name])), observations: count('observations'), entries: count('entries'), runs: count('dreamRuns') };
    case 'confirmedMemory': return { ...summary, recognized: value?.version === 1 && Array.isArray(value?.entries), entries: count('entries'), statuses: tally(value?.entries, 'status') };
    case 'directJournal': return { ...summary, recognized: value?.version === 1 && !!value.entries && typeof value.entries === 'object' && !Array.isArray(value.entries), entries: Object.keys(value?.entries || {}).length, statuses: tally(Object.values(value?.entries || {}), 'status') };
    case 'secretaryHistory': return { ...summary, recognized: value?.version === 1 && Array.isArray(value?.events) && Array.isArray(value?.coverage), events: count('events'), coverage: count('coverage') };
    case 'businessVocabulary': return { ...summary, recognized: value?.version === 1 && Array.isArray(value?.entries), entries: count('entries') };
    case 'proactiveState': {
      const keys = value?.sentKeys, recognized = Array.isArray(keys) && keys.every(key => typeof key === 'string' && key.trim() && key.length <= 1024);
      return { ...summary, recognized, sentKeys: recognized ? keys.length : 0, uniqueKeys: recognized ? new Set(keys).size : 0, morning: recognized ? keys.filter(key => /^briefing:morning:\d{4}-\d{2}-\d{2}$/.test(key)).length : 0, evening: recognized ? keys.filter(key => /^briefing:evening:\d{4}-\d{2}-\d{2}$/.test(key)).length : 0 };
    }
    default: return { ...summary, recognized: false };
  }
}

// 旧循环的缺省时刻沿用其已有合同，当前只生成配置证据，不启用任何候选工作者。
export function legacyProactiveSchedule(env, timezone = 'Asia/Shanghai') {
  const modes = (env.PROACTIVE_LOOP_MODES || 'morning,evening,reminder').split(',').map(value => value.trim());
  const clock = value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  const morningTime = env.PROACTIVE_MORNING_TIME || '08:30', eveningTime = env.PROACTIVE_EVENING_TIME || '20:30';
  const windowMinutes = Number(env.PROACTIVE_LOOP_WINDOW_MINUTES || 10), intervalSeconds = Number(env.PROACTIVE_LOOP_INTERVAL_SECONDS || 60);
  if (modes.some(mode => !['morning', 'evening', 'reminder'].includes(mode)) || new Set(modes).size !== modes.length || !clock(morningTime) || !clock(eveningTime) || !Number.isSafeInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 120 || !Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 3600) throw Error('旧主动循环配置无法识别');
  if (typeof timezone !== 'string' || !timezone.trim()) throw Error('旧主动循环时区无法识别');
  const canonical = zone => new Intl.DateTimeFormat('zh-CN', { timeZone: zone }).resolvedOptions().timeZone;
  if (env.TZ && canonical(env.TZ.replace(/^:/, '')) !== canonical(timezone)) throw Error('旧循环窗口和日历日期使用不同的时区，需要单独核对');
  canonical(timezone);
  const briefings = modes.filter(mode => mode !== 'reminder');
  return { enabled: briefings.length > 0, timezone, modes: briefings, morningTime, eveningTime, windowMinutes, intervalSeconds, conversationId: 'default' };
}

// 旧shell在收到systemd环境后source.env.proactive，因此文件字段最后覆盖。
export function proactiveEnvironment(base, inherited, fromFile) { return { ...base, ...inherited, ...fromFile }; }

// 意外混入凭据字段的文件只记录摘要与缺口，不复制其内容。
function containsCredential(value, depth = 0) {
  if (depth > 100) return true;
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => SECRET_KEY.test(key) || containsCredential(child, depth + 1));
}

// 一个业务文件保存完整原文用于恢复；后续再次核对摘要才能用于正式暂停窗口。
async function inspectFile(root, profile, kind, filename, output, privateFiles, gaps) {
  const resolved = absolute(root, filename), report = { profile, kind, path: resolved, exists: false };
  try {
    const info = await stat(resolved);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Object.assign(Error('文件不可检查'), { code: 'FILE_BUDGET' });
    const raw = await readFile(resolved);
    Object.assign(report, { exists: true, hash: hash(raw), bytes: raw.length, modifiedAt: info.mtime.toISOString() });
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    report.statistics = statistics(kind, value);
    if (!report.statistics.recognized) gaps.push({ kind: 'unrecognized_business_document', profile, file: kind });
    if (containsCredential(value)) { report.snapshotBlocked = true; gaps.push({ kind: 'credential_field_in_business_file', profile, file: kind }); return report; }
    const snapshotName = `${profile}-${kind}-${report.hash}.json`;
    const file = await open(path.join(output, snapshotName), 'wx', 0o600);
    try { await file.writeFile(raw); await file.sync(); } finally { await file.close(); }
    report.snapshot = snapshotName;
    privateFiles.push({ ...report });
  } catch (error) {
    if (error.code !== 'ENOENT') { report.error = errorCode(error); gaps.push({ kind: 'business_file_unreadable', profile, file: kind, code: report.error }); }
    else gaps.push({ kind: 'business_file_missing', profile, file: kind });
  }
  return report;
}

// 每个入口分别选实际路径，避免设置表与调度脚本采用不同默认值却被误认为同一份状态。
function pathsFor(root, env, setting, proactive = false) {
  const files = setting?.stateFiles;
  if (!files) return {};
  return {
    interaction: env.NAVI_SHORT_TERM_STATE_FILE || files.interaction,
    seedLite: proactive ? env.PROACTIVE_SEED_FILE || files.seedLite : env.SEED_LITE_STATE_FILE || files.seedLite,
    memoryDream: env.MEMORY_DREAM_STATE_FILE || files.memoryDream,
    wechatReminder: env.WECHAT_REMINDER_STATE_FILE || (proactive ? 'state/wechat-reminders.json' : files.wechatReminder),
    confirmedMemory: env.NAVI_CONFIRMED_MEMORY_FILE || files.confirmedMemory,
    secretaryHistory: env.NAVI_SECRETARY_HISTORY_FILE || files.secretaryHistory,
    businessVocabulary: env.NAVI_BUSINESS_VOCABULARY_FILE || files.businessVocabulary,
    directJournal: env.NAVI_DIRECT_JOURNAL_FILE || 'state/direct-message-journal.json',
    proactiveState: env.PROACTIVE_STATE_FILE || 'state/proactive-sent.json',
  };
}

// 微信登记只核对文件名与目标配置，不读取context-token或账户凭据文件正文。
async function ownership(profiles, services, gaps) {
  const values = key => [...new Set(profiles.map(profile => profile.env[key]).filter(Boolean))];
  const accounts = values('PROACTIVE_WECHAT_ACCOUNT_ID'), targets = values('PROACTIVE_WECHAT_TARGET'), calendars = values('FEISHU_MAIN_CALENDAR_ID');
  const openclaw = services.find(item => /openclaw/.test(item.name));
  const home = openclaw?.selected.HOME;
  const directory = openclaw?.selected.OPENCLAW_STATE_DIR ? path.join(openclaw.selected.OPENCLAW_STATE_DIR, 'openclaw-weixin', 'accounts') : home ? path.join(home, '.openclaw', 'openclaw-weixin', 'accounts') : undefined;
  let registered = [], configuredAccountHasContextFile = false;
  if (directory) {
    try { registered = (await readdir(directory)).filter(name => name.endsWith('.context-tokens.json')).map(name => name.slice(0, -'.context-tokens.json'.length)); configuredAccountHasContextFile = accounts.length === 1 && registered.includes(accounts[0]); }
    catch (error) { gaps.push({ kind: 'wechat_registry_not_verified', code: errorCode(error) }); }
  } else gaps.push({ kind: 'wechat_registry_location_unknown' });
  gaps.push({ kind: 'inbound_sender_ownership_requires_verified_binding', message: '主动发送目标与账号文件不能单独证明所有旧收件会话属于同一人。' });
  return { private: { accounts, targets, calendars, accountDirectory: directory, registeredAccountIds: registered }, public: { accountCount: accounts.length, targetCount: targets.length, calendarCount: calendars.length, configuredAccountUnique: accounts.length === 1, configuredTargetUnique: targets.length === 1, configuredCalendarUnique: calendars.length === 1, registeredAccountCount: registered.length, registeredAccountUnique: registered.length === 1, configuredAccountHasContextFile, accountHashes: accounts.map(hash), targetHashes: targets.map(hash), calendarHashes: calendars.map(hash), ownerBindingVerified: false } };
}

// 盘点过程允许写新的受限输出目录，禁止在旧服务根目录写入或覆盖既有快照。
export async function inspectLegacy({ legacyRoot, outputDirectory, serviceNames = [] }) {
  if (!path.isAbsolute(legacyRoot || '') || !path.isAbsolute(outputDirectory || '')) throw Error('需要绝对路径');
  const root = await realpath(legacyRoot), output = path.resolve(outputDirectory);
  const parent = await realpath(path.dirname(output));
  if (parent === root || parent.startsWith(root + path.sep) || output === root) throw Error('快照不能写入旧服务目录');
  await mkdir(output, { mode: 0o700 });
  const startedAt = new Date().toISOString(), gaps = [], privateFiles = [], files = [];
  const base = await environment(path.join(root, '.env'), gaps), proactive = await environment(path.join(root, '.env.proactive'), gaps);
  const services = [];
  for (const name of serviceNames) services.push(await service(name, root, gaps));
  const shadow = services.find(item => /shadow/.test(item.name)), loop = services.find(item => /proactive/.test(item.name)), gateway = services.find(item => /openclaw/.test(item.name));
  const profiles = [{ name: 'wechat', env: { ...base.selected, ...shadow?.selected, ...select({ NAVI_DIRECT_JOURNAL_FILE: gateway?.selected.NAVI_DIRECT_JOURNAL_FILE }) } }, { name: 'proactive', env: proactiveEnvironment(base.selected, loop?.selected, proactive.selected) }];
  for (const profile of profiles) {
    profile.settings = await settings(root, profile.env, gaps);
    profile.paths = pathsFor(root, profile.env, profile.settings, profile.name === 'proactive');
    for (const [kind, filename] of Object.entries(profile.paths)) files.push(await inspectFile(root, profile.name, kind, filename, output, privateFiles, gaps));
  }
  let proactiveSchedule;
  try {
    const profile = profiles.find(profile => profile.name === 'proactive'), timezone = profile.env.TIMEZONE || profile.settings?.timezone || 'Asia/Shanghai';
    // shell date遵守TZ或系统时区；两者与日历日期不一致时不能悄悄换时间。
    let dispatchTimezone = profile.env.TZ;
    if (!dispatchTimezone) { const localtime = await realpath('/etc/localtime'); dispatchTimezone = /\/zoneinfo\/(?:posix\/|right\/)?(.+)$/.exec(localtime)?.[1]; if (!dispatchTimezone) throw Error('系统时区无法核对'); }
    proactiveSchedule = legacyProactiveSchedule({ ...profile.env, TZ: dispatchTimezone }, timezone);
  }
  catch { gaps.push({ kind: 'unrecognized_proactive_schedule' }); }
  const owner = await ownership(profiles, services, gaps), changedFiles = [];
  for (const file of files.filter(item => item.hash)) {
    try { if (hash(await readFile(file.path)) !== file.hash) changedFiles.push({ profile: file.profile, kind: file.kind }); }
    catch { changedFiles.push({ profile: file.profile, kind: file.kind }); }
  }
  if (changedFiles.length) gaps.push({ kind: 'source_changed_during_inspection', files: changedFiles });
  const summary = { version: 1, startedAt, completedAt: new Date().toISOString(), legacyRoot: root, outputDirectory: output, cutoverReady: false, requiresStoppedWriterForFinalSnapshot: true, unchangedDuringInspection: changedFiles.length === 0, services: services.map(({ name, active, pid, workingDirectory, inspectionError }) => ({ name, active, pid, workingDirectory, inspectionError })), configurationFiles: [base, proactive].map(({ path: filename, exists, hash: digest }) => ({ path: filename, exists, hash: digest })), ownership: owner.public, files, ...(proactiveSchedule ? { proactiveSchedule } : {}), gaps };
  const privateManifest = { version: 1, startedAt, legacyRoot: root, profiles, services, ownership: owner.private, files: privateFiles, ...(proactiveSchedule ? { proactiveSchedule } : {}), summaryHash: hash(JSON.stringify(summary)) };
  for (const [name, value] of [['private-manifest.json', privateManifest], ['summary.json', summary]]) {
    const file = await open(path.join(output, name), 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8'); await file.sync(); } finally { await file.close(); }
  }
  return summary;
}

// 命令行只接收目录和服务名，不能通过参数携带数据库密码或账号授权。
async function main() {
  try {
    const opts = {};
    for (let index = 2; index < process.argv.length; index += 2) { const name = process.argv[index], value = process.argv[index + 1]; if (!['--legacy-root', '--output-directory', '--services'].includes(name) || typeof value !== 'string') throw Error('参数无效'); opts[name] = value; }
    const report = await inspectLegacy({ legacyRoot: opts['--legacy-root'], outputDirectory: opts['--output-directory'], serviceNames: opts['--services']?.split(',').filter(Boolean) || [] });
    process.stdout.write(JSON.stringify(report) + '\n');
  } catch (error) { process.stderr.write(JSON.stringify({ ok: false, code: errorCode(error), message: '旧服务盘点未完成；没有调用业务接口或切换服务。' }) + '\n'); process.exitCode = 1; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
