// 真实所有者导入准备只登记候选日历来源、复制个人缓存并生成预览，不应用业务计划或接管提醒。
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { parse } from 'dotenv';
import { loadConfig, readHostFile } from '../runtime/config.mjs';
import { createOwnerRuntime, personalDirectory } from './owner-host.mjs';
import { describeEventReference } from '../connectors/index.mjs';
import { buildImportPlan } from '../migration/index.mjs';

const MANAGEMENT_SCOPE = { tenantId: 'identity-management', userId: 'identity-service' };
const EVENT_KEYS = new Set(['eventId', 'providerEventId', 'existingEventId', 'recurringSeriesId', 'parentSeriesId', 'instanceId']);
const EVENT_ARRAYS = new Set(['eventIds', 'factIds', 'activeEventIds', 'partialDeletedEventIds', 'deletedEventIds', 'baselineIds', 'createdEventIds']);
const FACT_FIELDS = ['id', 'title', 'start', 'end', 'location', 'notes', 'busy', 'reminderMinutes', 'allDay', 'timezone', 'recurrence', 'url', 'etag', 'seriesId', 'recurrenceId'];

// 固定错误分类不包含用户日程、账户原值或底层异常。
export class PreparationError extends Error {
  constructor(code) { super('真实资料导入准备未完成，请核对服务器受限记录。'); this.name = 'PreparationError'; this.code = code; }
}
// 文件摘要使用原始UTF-8字节，不能把重排JSON当成原快照。
function sha(value) { return createHash('sha256').update(value).digest('hex'); }
// 结构化身份摘要用显式二元组，避免JSONB对象键顺序影响归属。
function scopeEqual(first, second) { return !!first && !!second && first.tenantId === second.tenantId && first.userId === second.userId; }
// 命令行只接受明确绝对路径，不以工作目录猜测生产位置。
function absolute(value) { if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new PreparationError('INVALID_PATH'); return path.resolve(value); }
// 有界私有JSON读取沿用宿主文件合同，不打印原文。
async function jsonFile(filename, maxBytes = 8 * 1024 * 1024) { return JSON.parse(await readHostFile(absolute(filename), { privateFile: true, maxBytes })); }

// 新目录先解析已有祖先，再拒绝落入旧业务目录的写入。
async function privateDirectory(value, legacyRoot) {
  value = absolute(value); let ancestor = value, suffix = [];
  for (;;) { try { ancestor = await fs.realpath(ancestor); break; } catch (error) { if (error.code !== 'ENOENT') throw error; suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor); } }
  const projected = path.join(ancestor, ...suffix);
  if (projected === legacyRoot || projected.startsWith(legacyRoot + path.sep)) throw new PreparationError('OUTPUT_OVERLAPS_LEGACY');
  await fs.mkdir(value, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(value), actual = await fs.realpath(value);
  if (info.isSymbolicLink() || !info.isDirectory() || info.mode & 0o077 || actual === legacyRoot || actual.startsWith(legacyRoot + path.sep)) throw new PreparationError('PRIVATE_DIRECTORY_REQUIRED');
  return actual;
}

// 预览不覆盖旧版本；个人缓存已有不同内容时保留当前候选缓存并报告差异。
async function writeImmutable(filename, content, { keepExisting = false } = {}) {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  try {
    const handle = await fs.open(filename, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(raw); await handle.sync(); } finally { await handle.close(); }
    return { created: true, matches: true, hash: sha(raw) };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await readHostFile(filename, { privateFile: true, maxBytes: 32 * 1024 * 1024 }), matches = sha(existing) === sha(raw);
    if (!matches && !keepExisting) throw new PreparationError('PREVIEW_CONFLICT');
    return { created: false, matches, hash: sha(existing) };
  }
}

// 更新受控绑定时原子替换文件，其他人的记录和原字段逐项保留。
async function saveBindings(filename, value) {
  const temp = filename + '.pending-' + randomUUID(), handle = await fs.open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temp, filename);
  const directory = await fs.open(path.dirname(filename), constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}

// 旧写入开关与主日历必须仍匹配受信所有者，读取不调用任何飞书接口。
async function checkGate(host, owner, manifest) {
  const legacyRoot = await fs.realpath(absolute(manifest.legacyRoot));
  if (await fs.realpath(host.legacy.envFile) !== path.join(legacyRoot, '.env')) throw new PreparationError('LEGACY_ENV_MISMATCH');
  const env = parse(await readHostFile(host.legacy.envFile, { privateFile: true }));
  if (env.LIVE_MAIN_CALENDAR_ENABLE_REAL_WRITE !== '1' || env.LIVE_MAIN_CALENDAR_CONFIRM_TEXT !== 'NAVI_WRITE_MAIN_CALENDAR' || env.FEISHU_MAIN_CALENDAR_ID !== owner.channel.calendarId || env.FEISHU_TEST_CALENDAR_ID === env.FEISHU_MAIN_CALENDAR_ID) throw new PreparationError('LEGACY_CALENDAR_GATE_MISMATCH');
  if (!env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET) throw new PreparationError('LEGACY_CALENDAR_CONFIG_MISSING');
  return { legacyRoot, timezone: env.TIMEZONE || 'Asia/Shanghai', envHash: sha(await fs.readFile(host.legacy.envFile)) };
}

// 资料来源必须与已完成bootstrap的唯一旧通道一致，不能由清单另外指定scope。
function checkOwner(owner, manifest) {
  const identity = manifest?.ownership;
  if (owner?.version !== 1 || owner.status !== 'complete' || !owner.scope?.tenantId || !owner.scope?.userId || !owner.bindingId || !identity || ![identity.accounts, identity.targets, identity.calendars, identity.registeredAccountIds].every(items => Array.isArray(items) && items.length === 1) || identity.accounts[0] !== owner.channel?.receivingAccountId || identity.targets[0] !== owner.channel.platformUserId || identity.calendars[0] !== owner.channel.calendarId || identity.registeredAccountIds[0] !== owner.channel.receivingAccountId) throw new PreparationError('OWNER_SOURCE_MISMATCH');
}

// 每份快照先核对当时SHA；可读当前源只用于标记是否已变化，不替换这份预览的原文。
async function snapshots(manifestFile, manifest) {
  const docs = {}, files = [], missing = [], snapshotRoot = path.dirname(manifestFile);
  // 旧循环与微信若各用一份业务状态，当前切换不能只取其中一份而丢失另一份。
  for (const kind of ['seedLite', 'wechatReminder', 'memoryDream', 'confirmedMemory']) {
    const wechat = manifest.files?.find(row => row.profile === 'wechat' && row.kind === kind), proactive = manifest.files?.find(row => row.profile === 'proactive' && row.kind === kind);
    if (wechat && proactive && (path.resolve(wechat.path) !== path.resolve(proactive.path) || wechat.hash !== proactive.hash)) throw new PreparationError('DIFFERING_LEGACY_BUSINESS_STORES');
  }
  for (const kind of ['interaction', 'seedLite', 'wechatReminder', 'confirmedMemory', 'memoryDream', 'secretaryHistory', 'businessVocabulary', 'directJournal', 'proactiveState']) {
    const matches = (manifest.files || []).filter(row => row.profile === (kind === 'proactiveState' ? 'proactive' : 'wechat') && row.kind === kind);
    if (!matches.length) { missing.push(kind); continue; }
    if (matches.length !== 1 || !/^[A-Za-z0-9_-]+\.json$/.test(matches[0].snapshot || '')) throw new PreparationError('INVALID_SNAPSHOT_LOCATION');
    const row = matches[0], filename = path.join(snapshotRoot, row.snapshot), raw = await readHostFile(filename, { privateFile: true, maxBytes: 32 * 1024 * 1024 });
    if (sha(raw) !== row.hash) throw new PreparationError('SNAPSHOT_HASH_MISMATCH');
    docs[kind] = JSON.parse(raw);
    let sourceStillMatches = false;
    try { sourceStillMatches = sha(await fs.readFile(row.path)) === row.hash; } catch { /* 正式暂停窗口必须重新读取缺失或变化的源，当前只保留已核对快照。 */ }
    files.push({ kind, path: row.path, snapshot: row.snapshot, hash: row.hash, sourceStillMatches });
  }
  for (const required of ['interaction', 'seedLite', 'wechatReminder', 'memoryDream']) if (!docs[required]) throw new PreparationError('REQUIRED_SNAPSHOT_MISSING');
  return { docs, files, missing };
}

// 用户消息保留原turn.id；助手原文也挂在同一真实turn.id下，通过role区分，不伪造微信发送ID。
export function historyFromInteraction(interaction) {
  const messages = [], seen = new Map(); let missingAssistantText = 0, missingTime = 0;
  for (const turn of interaction?.conversation_context?.turns || []) {
    if (typeof turn.id !== 'string' || !turn.id || typeof turn.text !== 'string') throw new PreparationError('INVALID_HISTORICAL_TURN');
    if (typeof turn.time !== 'string' || !Number.isFinite(Date.parse(turn.time))) { missingTime++; continue; }
    const add = (role, text) => {
      const key = JSON.stringify([role, turn.id]), previous = seen.get(key);
      if (previous) { if (previous.text !== text || previous.at !== turn.time) throw new PreparationError('HISTORICAL_MESSAGE_CONFLICT'); return; }
      const message = { role, messageId: turn.id, text, at: turn.time, provenance: { source: 'interaction-turn', turnId: turn.id, ...(role === 'assistant' ? { platformMessageIdUnavailable: true } : {}) } };
      seen.set(key, message); messages.push(message);
    };
    add('user', turn.text);
    if (typeof turn.assistantText === 'string' && turn.assistantText) add('assistant', turn.assistantText);
    else missingAssistantText++;
  }
  return { messages, missingAssistantText, missingTime };
}

// 只从结构化事件键和实际事实对象取编号，绝不按标题或相近名字猜映射。
export function collectReferencedEvents(values) {
  const events = new Map();
  const add = (externalId, candidate) => {
    if (typeof externalId !== 'string' || !externalId || externalId.length > 4096 || /[\x00-\x1f\x7f]/.test(externalId)) throw new PreparationError('INVALID_EVENT_REFERENCE');
    const existing = events.get(externalId) || { id: externalId }, fields = {};
    for (const key of FACT_FIELDS) if (candidate?.[key] !== undefined && key !== 'id') fields[key] = candidate[key];
    if (typeof candidate?.date === 'string' && typeof candidate.startTime === 'string') fields.start = candidate.date + ' ' + candidate.startTime;
    if (typeof candidate?.endTime === 'string' && (candidate.endDate || candidate.date)) fields.end = (candidate.endDate || candidate.date) + ' ' + candidate.endTime;
    events.set(externalId, { ...existing, ...fields });
  };
  function walk(value, key) {
    if (Array.isArray(value)) { if (EVENT_ARRAYS.has(key)) for (const entry of value) add(entry); else for (const entry of value) walk(entry); return; }
    if (!value || typeof value !== 'object') return;
    if (typeof value.id === 'string' && typeof value.title === 'string' && typeof value.start === 'string') add(value.id, value);
    for (const [field, child] of Object.entries(value)) {
      if (EVENT_KEYS.has(field) && typeof child === 'string') add(child, field === 'eventId' ? value : undefined);
      else walk(child, field);
    }
  }
  for (const value of values) walk(value);
  return [...events.values()].sort((first, second) => first.id.localeCompare(second.id));
}

// 分页读取当前个人目录，不扫描或注册其他人的来源。
async function all(repository, scope, collection) {
  const rows = []; let cursor = 0;
  for (let page = 0; page < 50; page++) { const chunk = await repository.list(scope, collection, { afterSequence: cursor, limit: 200 }); rows.push(...chunk); if (chunk.length < 200) return rows; cursor = chunk.at(-1).sequence; }
  throw new PreparationError('DIRECTORY_BUDGET');
}

// 绑定文件与目录重复执行时复用同一来源；既有撤销、冲突或用户新默认都不能被静默覆盖。
async function calendarTarget(runtime, host, owner, timezone) {
  const value = await jsonFile(host.legacy.bindingsFile);
  if (value.version !== 1 || !Array.isArray(value.bindings)) throw new PreparationError('INVALID_LEGACY_BINDINGS');
  const rows = value.bindings.filter(row => scopeEqual(row.scope, owner.scope));
  if (rows.length > 1 || rows.length === 1 && rows[0].calendarId !== owner.channel.calendarId) throw new PreparationError('OWNER_CALENDAR_BINDING_CONFLICT');
  let binding = rows[0];
  if (binding && binding.enabled !== true) throw new PreparationError('LEGACY_BINDING_REVOKED');
  if (!binding) {
    binding = { scope: owner.scope, bindingId: 'owner-feishu:' + sha(JSON.stringify([owner.scope.tenantId, owner.scope.userId, owner.channel.calendarId])), calendarId: owner.channel.calendarId, timezone, enabled: true };
    await saveBindings(host.legacy.bindingsFile, { ...value, bindings: [...value.bindings, binding] });
  }
  const accounts = (await all(runtime.repository, owner.scope, 'calendar-accounts')).filter(row => row.data.provider === 'feishu' && row.data.mode === 'legacy' && row.data.bindingId === binding.bindingId);
  if (accounts.length > 1 || accounts[0]?.data.enabled === false) throw new PreparationError('CALENDAR_DIRECTORY_CONFLICT');
  let selected;
  if (accounts.length) {
    const directories = (await all(runtime.repository, owner.scope, 'calendar-directories')).filter(row => row.data.accountId === accounts[0].id && row.data.externalId === owner.channel.calendarId);
    if (directories.length !== 1 || directories[0].data.enabled === false || !directories[0].data.writable) throw new PreparationError('CALENDAR_DIRECTORY_CONFLICT');
    selected = directories[0].id;
  } else {
    const registered = await runtime.calendars.registerManagedAccount(owner.scope, { provider: 'feishu', name: '飞书日历', timezone, legacyBindingId: binding.bindingId, calendars: [{ id: owner.channel.calendarId, name: '主日历', writable: true, provider: 'feishu' }] });
    selected = registered.calendars[0].id;
  }
  const current = await runtime.calendars.getDefaultTarget(owner.scope);
  if (current && current.calendarId !== selected) throw new PreparationError('OWNER_DEFAULT_CHANGED');
  return current || runtime.calendars.setDefaultTarget(owner.scope, selected);
}

// 登记来源映射只说明旧快照归属，不声称日程当前仍存在；实际修改仍需重新读取日历。
async function referenceMappings(repository, scope, target, sourceId, events) {
  const result = [];
  await repository.transaction(scope, async tx => {
    for (const event of events) {
      const relation = describeEventReference({ scope, calendarId: target.calendarId, provider: 'feishu', event, timezone: target.timezone });
      const old = await tx.get('calendar-references', relation.id);
      if (old && (old.data.calendarId !== target.calendarId || old.data.externalId !== event.id || old.data.deleted)) throw new PreparationError('REFERENCE_STATE_CHANGED');
      if (!old) await tx.put('calendar-references', relation.id, { referenceVersion: 2, calendarId: target.calendarId, externalId: event.id, deleted: false, kind: relation.kind, ...(relation.seriesId ? { seriesReferenceId: relation.seriesId, seriesExternalId: relation.seriesExternalId } : {}), ...(relation.occurrenceStamp ? { occurrenceStamp: relation.occurrenceStamp } : {}), snapshot: event, provenance: { source: 'legacy-snapshot', currentExistenceUnverified: true } });
      result.push({ sourceId, providerEventId: event.id, ref: relation.id });
    }
  });
  return result;
}

// 个人历史和词汇只复制到同一scope的独立目录，既有不同缓存保持原值。
async function personalCaches(host, scope, docs, legacyRoot) {
  if (!host.personalDirectory) throw new PreparationError('PERSONAL_DIRECTORY_REQUIRED');
  const destination = await privateDirectory(personalDirectory(host.personalDirectory, scope), legacyRoot), copied = [];
  for (const [kind, filename] of [['secretaryHistory', 'history.json'], ['businessVocabulary', 'vocabulary.json']]) if (docs[kind]) copied.push({ kind, ...await writeImmutable(path.join(destination, filename), JSON.stringify(docs[kind]), { keepExisting: true }) });
  return { destination, files: copied };
}

// 只生成计划及核对摘要；调用路径中不包含applyPlan、监听HTTP、真实日历探测或提醒发送。
export async function prepareOwnerImport({ runtimeConfig, hostConfig, ownerReceipt, legacyManifest, outputDirectory }, { runtimeFactory = createOwnerRuntime, now = Date.now } = {}) {
  const config = await loadConfig(absolute(runtimeConfig)), host = await jsonFile(hostConfig), owner = await jsonFile(ownerReceipt), manifest = await jsonFile(legacyManifest);
  checkOwner(owner, manifest);
  const gate = await checkGate(host, owner, manifest), source = await snapshots(absolute(legacyManifest), manifest), directory = await privateDirectory(outputDirectory, gate.legacyRoot);
  if (config.reminders?.enabled) throw new PreparationError('CANDIDATE_REMINDERS_MUST_STAY_DISABLED');
  const release = await lockfile.lock(host.legacy.bindingsFile, { realpath: true, lockfilePath: host.legacy.bindingsFile + '.prepare.lock', retries: 0 });
  let runtime;
  try {
    runtime = await runtimeFactory(config, host);
    await runtime.identity.assertStoredScope(owner.scope, { authorization: { kind: 'wechat', id: owner.bindingId } });
    const binding = await runtime.repository.read(MANAGEMENT_SCOPE, 'identity_bindings', owner.bindingId);
    if (!binding || binding.data.receivingAccountId !== owner.channel.receivingAccountId || binding.data.platformUserId !== owner.channel.platformUserId) throw new PreparationError('OWNER_BINDING_CHANGED');
    const target = await calendarTarget(runtime, host, owner, gate.timezone), doc = source.docs.interaction;
    if (doc.version !== 1 || !doc.state || typeof doc.state !== 'object' || Array.isArray(doc.state) || doc.savedAt !== undefined && (!Number.isSafeInteger(doc.savedAt) || doc.savedAt < 0)) throw new PreparationError('INVALID_INTERACTION_SNAPSHOT');
    const history = historyFromInteraction(doc.state), sourceId = 'wechat-' + sha(JSON.stringify([owner.scope.tenantId, owner.scope.userId, owner.channel.receivingAccountId, owner.channel.platformUserId]));
    const state = { sessions: [{ conversationId: 'default', interaction: doc.state, messages: history.messages, ...(doc.savedAt === undefined ? {} : { savedAt: doc.savedAt }) }], todos: source.docs.seedLite.seedItems, reminders: { jobs: source.docs.wechatReminder.jobs, series: source.docs.wechatReminder.recurringSeries || [] }, ...(source.docs.confirmedMemory ? { confirmedMemory: source.docs.confirmedMemory } : {}), experience: source.docs.memoryDream, ...(source.docs.proactiveState ? { proactiveSent: source.docs.proactiveState } : {}), ...(manifest.proactiveSchedule ? { proactiveSchedule: manifest.proactiveSchedule } : {}) };
    const events = collectReferencedEvents([source.docs.secretaryHistory, state]), eventMappings = await referenceMappings(runtime.repository, owner.scope, target, sourceId, events);
    const importId = 'owner-' + sha(JSON.stringify([owner.scope.tenantId, owner.scope.userId, source.files.map(file => [file.kind, file.hash])]));
    const plan = buildImportPlan({ importId, scope: owner.scope, sources: [{ sourceId, kind: 'wechat', scope: owner.scope, target, channel: { provider: 'wechat', receivingAccountId: owner.channel.receivingAccountId, platformUserId: owner.channel.platformUserId }, snapshot: state }], eventMappings });
    const cache = await personalCaches(host, owner.scope, source.docs, gate.legacyRoot), planFile = path.join(directory, 'plan-' + plan.digest + '.json');
    await writeImmutable(planFile, JSON.stringify(plan, null, 2) + '\n');
    const categories = {};
    for (const item of plan.preview.reviewItems) categories[item.kind] = (categories[item.kind] || 0) + 1;
    const businessCounts = {};
    for (const collection of ['core_state', 'core_user', 'messages', 'operations', 'deliveries', 'migration_receipts', 'proactive_sent']) businessCounts[collection] = (await all(runtime.repository, owner.scope, collection)).length;
    const report = { ok: true, preparedAt: new Date(now()).toISOString(), applied: false, flowSwitched: false, remindersActivated: false, oldWriterStillNeedsPause: true, scope: owner.scope, targetHash: sha(JSON.stringify([target.accountId, target.calendarId])), planFile, planDigest: plan.digest, importId, sourceId, sourceFiles: source.files.map(({ kind, hash, sourceStillMatches }) => ({ kind, hash, sourceStillMatches })), missingSourceKinds: source.missing, sourceStillCurrent: source.files.every(file => file.sourceStillMatches), messages: history.messages.length, missingAssistantText: history.missingAssistantText, missingMessageTime: history.missingTime, eventMappings: eventMappings.length, todos: plan.preview.todos, experienceEntries: source.docs.memoryDream.entries?.length || 0, preparedExperienceEntries: plan.records.find(row => row.collection === 'core_user' && row.id === 'experience')?.data.entries?.length || 0, archivedTodoSources: plan.records.filter(row => row.collection === 'migration_sources').reduce((count, row) => count + (row.data.idMaps.archivedTodos?.length || 0), 0), proactiveSentKeys: plan.preview.proactiveSentKeys, proactiveSchedule: manifest.proactiveSchedule || null, reminderJobs: plan.preview.reminderJobs, reminderStatuses: (state.reminders.jobs || []).reduce((counts, job) => { const status = ['pending', 'sent', 'failed'].includes(job.status) ? job.status : 'other'; counts[status] = (counts[status] || 0) + 1; return counts; }, {}), recurringSeries: plan.preview.recurringSeries, activeReminders: plan.preview.activeReminders, unknownReceipts: plan.preview.unknownReceipts, requiresReview: plan.preview.requiresReview, reviewCategories: categories, candidateBusinessRecordCounts: businessCounts, personalCaches: cache.files };
    await writeImmutable(path.join(directory, 'report-' + sha(JSON.stringify(report)) + '.json'), JSON.stringify(report, null, 2) + '\n');
    return report;
  } finally { try { await runtime?.close(); } finally { await release(); } }
}

// 命令行输出仅为脱敏数量和原因类别，计划原文始终留在服务器受限目录。
async function main() {
  try {
    const options = {};
    const names = { '--runtime-config': 'runtimeConfig', '--host-config': 'hostConfig', '--owner-receipt': 'ownerReceipt', '--legacy-manifest': 'legacyManifest', '--output-directory': 'outputDirectory' };
    for (let index = 2; index < process.argv.length; index += 2) { const key = names[process.argv[index]], value = process.argv[index + 1]; if (!key || typeof value !== 'string') throw new PreparationError('INVALID_ARGUMENT'); options[key] = value; }
    process.stdout.write(JSON.stringify(await prepareOwnerImport(options)) + '\n');
  } catch (error) { process.stderr.write(JSON.stringify({ ok: false, code: error instanceof PreparationError ? error.code : 'OWNER_IMPORT_PREPARATION_FAILED', message: '导入准备未完成，尚未应用业务计划或接管提醒。' }) + '\n'); process.exitCode = 1; }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
