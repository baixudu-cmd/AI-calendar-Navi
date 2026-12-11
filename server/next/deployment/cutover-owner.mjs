// 所有者有界切换与恢复入口；默认只准备配置，真实执行必须明确调用且通过模型与语义验收门禁。
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';
import { inspectLegacy } from './inspect-legacy.mjs';
import { prepareOwnerImport } from './prepare-owner-import.mjs';
import { createOwnerRuntime } from './owner-host.mjs';
import { loadConfig, readHostFile, validateConfig, wechatSecretSource } from '../runtime/config.mjs';
import { validateMediaSettings } from '../channels/media.mjs';
import { signWechatEnvelope } from '../channels/wechat.mjs';
import { applyPlan, verifyImport } from '../migration/index.mjs';
import { hash } from '../migration/contracts.mjs';
import { proactiveSchedule } from '../migration/proactive.mjs';

const exec = promisify(execFile);
const BUSINESS = ['core_state', 'core_user', 'messages', 'operations', 'deliveries', 'leases', 'proactive_sent'];
// 错误只暴露分类，不把账户、业务正文、环境配置或底层命令结果输出。
export class CutoverError extends Error { constructor(code) { super('切换暂停，请保留服务器执行记录。'); this.name = 'CutoverError'; this.code = code; } }
// 路径和服务角色由显式配置提供，业务函数不内置线上机器的位置。
function absolute(value) { if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new CutoverError('INVALID_PATH'); return path.resolve(value); }
// 服务别名统一后再检查，防止.service后缀绕开保留模型服务的约束。
function serviceName(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9_.@-]{1,100}$/.test(value)) throw new CutoverError('INVALID_SERVICE'); return value.replace(/\.service$/, ''); }
// 只接受准备好的角色和路径；切换次数和每次等待都有上限。
function configuration(input) {
  const config = structuredClone(input);
  if (config?.version !== 1) throw new CutoverError('INVALID_CONFIGURATION');
  for (const field of ['runtimeConfig', 'hostConfig', 'ownerReceipt', 'initialManifest', 'acceptanceFile', 'runDirectory', 'legacyRoot', 'gatewayDropinFile', 'candidateDropinFile', 'nodeExecutable', 'ownerHostEntrypoint', 'bridgeModule']) config[field] = absolute(config[field]);
  if (!config.services || !Array.isArray(config.services.preserved) || config.services.preserved.length < 2) throw new CutoverError('PRESERVED_MODEL_SERVICES_REQUIRED');
  const actors = ['gateway', 'shadow', 'proactive', 'candidate'].map(role => config.services[role] = serviceName(config.services[role]));
  config.services.preserved = config.services.preserved.map(serviceName);
  if (new Set([...actors, ...config.services.preserved]).size !== actors.length + config.services.preserved.length) throw new CutoverError('SERVICE_ROLE_COLLISION');
  config.bridge ||= {}; for (const field of ['configFile', 'journalPath']) config.bridge[field] = absolute(config.bridge[field]);
  if (!config.bridge.media || !Array.isArray(config.bridge.media.mediaDirectories) || !config.bridge.media.mediaDirectories.length) throw new CutoverError('MEDIA_CONFIGURATION_REQUIRED');
  try { validateMediaSettings(config.bridge.media); }
  catch { throw new CutoverError('MEDIA_CONFIGURATION_REQUIRED'); }
  config.bridge.media.mediaDirectories = config.bridge.media.mediaDirectories.map(absolute);
  for (const [key, fallback, maximum] of [['drainMs', 120000, 180000], ['phaseTimeoutMs', 30000, 60000], ['cutoverMs', 600000, 900000]]) { config[key] ??= fallback; if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > maximum) throw new CutoverError('INVALID_TIMEOUT'); }
  return config;
}
// 私有JSON只有服务器管理员可读，原文不会进入日志。
async function json(filename, maxBytes = 32 * 1024 * 1024) { return JSON.parse(await readHostFile(filename, { privateFile: true, maxBytes })); }
// 受限执行目录不能落入原业务目录，也不能借用已有软链接。
async function privateDirectory(value, legacyRoot) {
  value = absolute(value); let ancestor = value, suffix = [];
  for (;;) { try { ancestor = await fs.realpath(ancestor); break; } catch (error) { if (error.code !== 'ENOENT') throw error; suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor); } }
  const projected = path.join(ancestor, ...suffix), legacy = await fs.realpath(legacyRoot);
  if (projected === legacy || projected.startsWith(legacy + path.sep)) throw new CutoverError('RUN_DIRECTORY_OVERLAPS_LEGACY');
  await fs.mkdir(value, { recursive: true, mode: 0o700 }); const info = await fs.lstat(value);
  if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077) throw new CutoverError('PRIVATE_DIRECTORY_REQUIRED');
  return fs.realpath(value);
}
// 所有配置与receipt都先完整落盘再替换；不会把秘密写到终端。
async function atomic(filename, content, mode = 0o600) {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  try { if ((await fs.lstat(filename)).isSymbolicLink()) throw new CutoverError('SYMLINK_REJECTED'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = filename + '.pending-' + randomUUID(), file = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
  try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
  await fs.rename(temporary, filename); const directory = await fs.open(path.dirname(filename), constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}
// systemd参数明确转义，路径中的百分号不会被解释成服务变量。
function unitValue(value) { return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"'; }
// 真实systemd适配器只接收角色服务名，元信息原文仅保存在受限备份中。
function systemdAdapter(timeout) {
  const call = (verb, name) => exec('systemctl', name ? [verb, serviceName(name)] : [verb], { timeout, maxBuffer: 1024 * 1024 });
  return {
    stop: name => call('stop', name), start: name => call('start', name), reload: () => call('daemon-reload'),
    async disable(name) { await call('disable', name); if ((await this.describe(name)).unitFileState === 'enabled-runtime') await exec('systemctl', ['--runtime', 'disable', serviceName(name)], { timeout, maxBuffer: 1024 * 1024 }); },
    async restoreEnabled(name, state) { if (state === 'enabled') await call('enable', name); else if (state === 'enabled-runtime') await exec('systemctl', ['--runtime', 'enable', serviceName(name)], { timeout, maxBuffer: 1024 * 1024 }); },
    async describe(name) {
      const { stdout } = await exec('systemctl', ['show', serviceName(name), '--property=ActiveState,SubState,MainPID,UnitFileState,FragmentPath,DropInPaths,EnvironmentFiles,ExecStart,WorkingDirectory,User,Group'], { timeout, maxBuffer: 1024 * 1024 });
      const values = Object.fromEntries(stdout.trim().split('\n').map(line => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)]; }));
      const files = [values.FragmentPath, ...(values.DropInPaths || '').split(/\s+/), ...[...(values.EnvironmentFiles || '').matchAll(/([^\s]+)\s+\(ignore_errors=(?:yes|no)\)/g)].map(match => match[1])].filter(value => value?.startsWith('/'));
      return { active: values.ActiveState === 'active', unitFileState: values.UnitFileState, files, raw: stdout };
    },
  };
}
// 分页读取只限定当前owner，不扫描其他合成用户或团队成员的私人业务。
async function all(repository, scope, collection) {
  const output = []; let cursor = 0;
  for (let page = 0; page < 50; page++) { const rows = await repository.list(scope, collection, { afterSequence: cursor, limit: 200 }); output.push(...rows); if (rows.length < 200) return output; cursor = rows.at(-1).sequence; }
  throw new CutoverError('BUSINESS_SCAN_BUDGET');
}
// 模型和自然语言验收缺一项就不允许真实停服务。
async function acceptance(filename) {
  const value = await json(filename);
  const suites = ['model', 'semantic'];
  if (value.version !== 1 || value.approved !== true || !suites.every(key => Number.isSafeInteger(value[key]?.passed) && value[key].passed >= 0 && Number.isSafeInteger(value[key]?.failed) && value[key].failed >= 0 && value[key].passed + value[key].failed > 0) || value.exceptions !== undefined && (!Array.isArray(value.exceptions) || value.exceptions.length > 20)) throw new CutoverError('ACCEPTANCE_REQUIRED');
  const exceptions = [], counts = { model: 0, semantic: 0 }, seen = new Set();
  for (const item of value.exceptions || []) {
    if (!item || Object.keys(item).some(key => !['suite', 'caseId', 'reviewFile', 'reviewSha256', 'sourceFile'].includes(key)) || !suites.includes(item.suite) || typeof item.caseId !== 'string' || !item.caseId || !/^[a-f0-9]{64}$/.test(item.reviewSha256 || '')) throw new CutoverError('INVALID_SEMANTIC_EXCEPTION');
    const reviewRaw = await readHostFile(absolute(item.reviewFile), { privateFile: true }), sourceRaw = await readHostFile(absolute(item.sourceFile), { privateFile: true, maxBytes: 32 * 1024 * 1024 });
    const review = JSON.parse(reviewRaw), source = JSON.parse(sourceRaw), reviewDigest = createHash('sha256').update(reviewRaw).digest('hex'), sourceDigest = createHash('sha256').update(sourceRaw).digest('hex');
    if (reviewDigest !== item.reviewSha256 || review.version !== 1 || review.originalProgramPassed !== false || review.originalScorerUnchanged !== true || review.semanticVerdict !== 'passed' || review.sourceSha256 !== sourceDigest || !Array.isArray(review.checks) || review.checks.length < 3 || review.checks.some(check => check.passed !== true) || source.scenario?.id !== item.caseId || source.result?.passed !== false || seen.has(item.suite + ':' + item.caseId)) throw new CutoverError('INVALID_SEMANTIC_EXCEPTION');
    seen.add(item.suite + ':' + item.caseId); counts[item.suite]++;
    exceptions.push({ suite: item.suite, caseId: item.caseId, reviewDigest, sourceDigest });
  }
  if (suites.some(key => value[key].failed !== counts[key])) throw new CutoverError('ACCEPTANCE_REQUIRED');
  return { digest: hash(value), rawCounts: Object.fromEntries(suites.map(key => [key, { passed: value[key].passed, failed: value[key].failed }])), reviewedExceptions: exceptions };
}
// 当前自动交接只支持已经验证的纯发送历史，新增待发、模板或不明结果都需要重新审阅。
function reminderHistory(plan) {
  const records = plan.records.filter(row => row.collection === 'migration_reminders');
  if (records.length !== 1 || records[0].data.requiresReview || records[0].data.series.length || records[0].data.jobs.some(job => job.status !== 'sent' || job.deliveryUncertain)) throw new CutoverError('REMINDER_HANDOFF_REQUIRES_REVIEW');
  return { jobs: records[0].data.jobs, series: records[0].data.series };
}
// 早晚报接管配置必须在写入计划前明确，不能先导入再发现缺失。
function briefingPolicy(plan) {
  const records = plan.records.filter(row => row.collection === 'migration_proactive');
  if (records.length !== 1 || !records[0].data.schedule) throw new CutoverError('PROACTIVE_HANDOFF_REQUIRES_REVIEW');
  try { return proactiveSchedule(records[0].data.schedule); } catch { throw new CutoverError('PROACTIVE_HANDOFF_REQUIRES_REVIEW'); }
}
// 最终快照再次核对唯一旧微信目标键，不能只沿用准备阶段的旧归属结论。
async function finalOwner(manifest, owner) {
  const legacy = manifest.ownership;
  if (![legacy?.accounts, legacy?.targets, legacy?.calendars, legacy?.registeredAccountIds].every(items => Array.isArray(items) && items.length === 1) || legacy.accounts[0] !== owner.channel.receivingAccountId || legacy.targets[0] !== owner.channel.platformUserId || legacy.calendars[0] !== owner.channel.calendarId || legacy.registeredAccountIds[0] !== owner.channel.receivingAccountId) throw new CutoverError('FINAL_OWNER_CHANGED');
  const context = await json(path.join(legacy.accountDirectory, owner.channel.receivingAccountId + '.context-tokens.json'));
  if (!context || Array.isArray(context) || Object.keys(context).length !== 1 || Object.keys(context)[0] !== owner.channel.platformUserId) throw new CutoverError('FINAL_OWNER_CHANGED');
}
// 受限备份保持原文件权限信息，备份副本本身统一600；原业务文件始终不改。
async function backup(filename, directory, index) {
  try {
    const info = await fs.lstat(filename); if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024 * 1024) throw new CutoverError('BACKUP_SOURCE_INVALID');
    const raw = await fs.readFile(filename), saved = path.join(directory, String(index) + '-' + createHash('sha256').update(filename).digest('hex') + '.backup');
    await atomic(saved, raw); return { path: filename, existed: true, backup: saved, hash: createHash('sha256').update(raw).digest('hex'), mode: info.mode & 0o777 };
  } catch (error) { if (error.code === 'ENOENT') return { path: filename, existed: false }; throw error; }
}

// 本入口可以注入systemd、Runtime、快照和时钟替身；导入模块不会实际切换。
export function createOwnerCutover(value, ports = {}) {
  const config = configuration(value), systemd = ports.systemd || systemdAdapter(config.phaseTimeoutMs), now = ports.now || Date.now;
  const wait = ports.wait || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const inspect = ports.inspect || inspectLegacy, prepareImport = ports.prepareImport || prepareOwnerImport, runtimeFactory = ports.runtimeFactory || createOwnerRuntime;
  const phaseLog = event => { try { ports.onPhase?.(event); } catch { /* 日志回调不能改变已经保存的执行阶段。 */ } };

  // 每次入口只允许一个管理员进程推进同一receipt。
  async function locked(action) {
    const directory = await privateDirectory(config.runDirectory, config.legacyRoot), release = await lockfile.lock(directory, { realpath: true, lockfilePath: path.join(directory, '.cutover.lock'), retries: 0 });
    const receiptFile = path.join(directory, 'cutover-receipt.json'); let receipt, runtime, deadlineEnabled = false;
    try {
      try { receipt = await json(receiptFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (receipt && receipt.configurationDigest !== hash(config)) throw new CutoverError('CUTOVER_CONFIGURATION_CHANGED');
      receipt ||= { version: 1, runId: randomUUID(), configurationDigest: hash(config), status: 'prepared', createdAt: now(), phases: {}, backups: [] };
      const save = () => atomic(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
      await save();
      const loaded = { runtime: await loadConfig(config.runtimeConfig), host: await json(config.hostConfig), owner: await json(config.ownerReceipt) };
      if (loaded.owner.status !== 'complete') throw new CutoverError('OWNER_BOOTSTRAP_REQUIRED');
      const ownerFingerprint = hash([loaded.owner.scope.tenantId, loaded.owner.scope.userId, loaded.owner.bindingId, loaded.owner.channel]);
      if (receipt.ownerFingerprint && receipt.ownerFingerprint !== ownerFingerprint) throw new CutoverError('CUTOVER_OWNER_CHANGED');
      receipt.ownerFingerprint = ownerFingerprint; await save();
      const getRuntime = async () => runtime ||= await runtimeFactory(loaded.runtime, loaded.host);
      const stopped = async names => { for (const name of names) if ((await systemd.describe(name)).active) throw new CutoverError('EXECUTOR_STILL_RUNNING'); };
      // 重新核对开机状态，不能只看到旧进程已停就允许新执行者接管。
      const oldDisabled = async () => { for (const name of [config.services.shadow, config.services.proactive]) { const status = await systemd.describe(name); if (status.active || ['enabled', 'enabled-runtime'].includes(status.unitFileState)) throw new CutoverError('LEGACY_EXECUTOR_NOT_DISABLED'); } };
      const saveFailure = async error => { receipt.status = 'paused'; receipt.failureCode = error instanceof CutoverError ? error.code : 'CUTOVER_OPERATION_FAILED'; await save(); };
      const step = async (name, work, repeat = false) => {
        if (!repeat && receipt.phases[name]?.status === 'complete') return receipt.phases[name].data;
        if (deadlineEnabled && receipt.startedAt && now() - receipt.startedAt > config.cutoverMs) throw new CutoverError('CUTOVER_DEADLINE');
        receipt.phases[name] = { status: 'started', startedAt: now() }; await save(); phaseLog({ phase: name, status: 'started' });
        try { const data = await work(); receipt.phases[name] = { ...receipt.phases[name], status: 'complete', completedAt: now(), data: data ?? null }; await save(); phaseLog({ phase: name, status: 'complete' }); return data; }
        catch (error) { receipt.phases[name].status = 'failed'; await saveFailure(error); phaseLog({ phase: name, status: 'failed', code: receipt.failureCode }); throw error; }
      };
      try { return await action({ directory, receipt, loaded, getRuntime, stopped, oldDisabled, step, save, limitExecution: () => { deadlineEnabled = true; } }); }
      catch (error) { if (receipt.status !== 'requires_delta_reconciliation') await saveFailure(error); throw error; }
      finally { await runtime?.close(); }
    } finally { await release(); }
  }

  // 只准备可审阅配置；不会停服务、应用计划或改正在使用的配置。
  async function artifacts(context) {
    return context.step('prepare_artifacts', async () => {
      const { loaded, directory } = context, initial = await json(config.initialManifest);
      if (loaded.runtime.reminders?.enabled) throw new CutoverError('CANDIDATE_REMINDERS_ALREADY_ENABLED');
      const journal = initial.files?.find(row => row.profile === 'wechat' && row.kind === 'directJournal');
      if (!journal || path.resolve(journal.path) !== config.bridge.journalPath) throw new CutoverError('LEGACY_JOURNAL_PATH_MISMATCH');
      if (config.bridge.media.localOcrFallback) await readHostFile(config.bridge.media.envFile, { privateFile: true });
      const owner = loaded.owner, grantsFile = absolute(loaded.runtime.model.grantsFile), grants = await json(grantsFile);
      if (grants.version !== 1 || !Array.isArray(grants.grants)) throw new CutoverError('INVALID_MODEL_GRANTS');
      const owned = grants.grants.filter(row => row.tenantId === owner.scope.tenantId && row.userId === owner.scope.userId);
      if (owned.length > 1) throw new CutoverError('MODEL_GRANT_CONFLICT');
      const nextGrants = { ...grants, grants: [...grants.grants.filter(row => !owned.includes(row)), { ...owner.scope, enabled: true }] };
      const nextRuntime = validateConfig({ ...loaded.runtime, reminders: { ...loaded.runtime.reminders, enabled: true, workerId: 'owner-' + context.receipt.runId }, briefings: { ...loaded.runtime.briefings, enabled: true, workerId: 'owner-briefings-' + context.receipt.runId } });
      const bridge = { version: 1, legacyDirectory: loaded.runtime.legacyDirectory, endpoint: `http://${loaded.runtime.http.host === '::1' ? '[::1]' : loaded.runtime.http.host}:${loaded.runtime.http.port}/api`, wechatSecretsFile: loaded.runtime.wechat.secretsFile, journalPath: config.bridge.journalPath, timeoutMs: 180000, media: config.bridge.media };
      const gatewayDropin = '[Service]\nEnvironment=' + unitValue('NAVI_DIRECT_BRIDGE_MODULE=' + pathToFileURL(config.bridgeModule).href) + '\nEnvironment=' + unitValue('NAVI_NEXT_BRIDGE_CONFIG_FILE=' + config.bridge.configFile) + '\n';
      const candidateDropin = '[Service]\nExecStart=\nExecStart=' + [config.nodeExecutable, config.ownerHostEntrypoint, '--config', config.runtimeConfig, '--host-config', config.hostConfig].map(unitValue).join(' ') + '\n';
      const filename = path.join(directory, 'prepared-configurations.json');
      await atomic(filename, JSON.stringify({ nextRuntime, nextGrants, grantsFile, bridge, gatewayDropin, candidateDropin }, null, 2) + '\n');
      return { filename, scope: owner.scope, passwordCopied: false, originalAgentIdPreserved: true };
    });
  }

  // 候选实际业务记录一旦偏离本次计划或接管意图，就不能恢复旧写入者。
  async function businessChanged(context) {
    const runtime = await context.getRuntime(), scope = context.loaded.owner.scope, phase = context.receipt.phases.fresh_preview;
    if (!phase?.data?.planFile) { for (const collection of BUSINESS) if ((await all(runtime.repository, scope, collection)).length) return true; return false; }
    const plan = await json(phase.data.planFile), rows = new Map(plan.records.map(row => [row.collection + ':' + row.id, hash(row.data)]));
    const reminder = context.receipt.handoffIntent;
    if (reminder) { rows.set('core_user:reminders', reminder.jobsHash); rows.set('core_user:reminder_owner', reminder.ownerHash); }
    const imported = await runtime.repository.list(scope, 'migration_receipts', { limit: 200 });
    if (imported.length && !(await verifyImport({ repository: runtime.repository, scope, plan })).ok) return true;
    for (const collection of BUSINESS) for (const row of await all(runtime.repository, scope, collection)) {
      const actual = hash(row.data), activationPending = context.receipt.phases.activate_ownership?.status !== 'complete';
      if (collection === 'core_user' && row.id === 'briefing_receipt_cursor') continue;
      if (collection === 'core_user' && row.id === 'reminder_owner' && context.receipt.phases.recovery_disable_candidate_reminders && actual === context.receipt.rollbackIntent?.ownerHash) continue;
      if (collection === 'core_user' && row.id === 'reminder_owner' && activationPending && actual === reminder?.previousOwnerHash) continue;
      if (rows.get(collection + ':' + row.id) !== actual) return true;
    }
    return false;
  }

  // 正式切换必须在主线模型及语义验收后显式执行，各阶段可以依据receipt继续。
  async function execute() {
    const accepted = await acceptance(config.acceptanceFile);
    return locked(async context => {
      const { receipt, loaded, step, save, stopped, oldDisabled, directory } = context;
      receipt.acceptanceProof = accepted; await save();
      if (receipt.status === 'complete') return { ok: true, replayed: true, status: 'complete', runId: receipt.runId };
      if (['rolled_back', 'requires_delta_reconciliation'].includes(receipt.status)) throw new CutoverError('CUTOVER_CANNOT_RESUME');
      const prepared = await artifacts(context); receipt.startedAt ||= now(); receipt.status = 'running'; context.limitExecution(); await save();
      await step('backup', async () => {
        const runtime = await context.getRuntime();
        await runtime.identity.assertStoredScope(loaded.owner.scope, { authorization: { kind: 'wechat', id: loaded.owner.bindingId } });
        for (const collection of BUSINESS) if ((await all(runtime.repository, loaded.owner.scope, collection)).length) throw new CutoverError('CANDIDATE_OWNER_NOT_EMPTY');
        const services = {};
        for (const name of [...Object.values(config.services).filter(item => typeof item === 'string'), ...config.services.preserved]) services[name] = await systemd.describe(name);
        if (Object.values(services).some(value => typeof value.unitFileState !== 'string' || !value.unitFileState)) throw new CutoverError('SERVICE_ENABLEMENT_UNKNOWN');
        if ([config.services.gateway, config.services.candidate].some(name => services[name].unitFileState !== 'enabled')) throw new CutoverError('NEW_SERVICES_MUST_BE_ENABLED');
        receipt.originalServices = Object.fromEntries(Object.entries(services).map(([name, value]) => [name, { active: value.active, unitFileState: value.unitFileState }]));
        const files = [...new Set([config.runtimeConfig, config.hostConfig, config.gatewayDropinFile, config.candidateDropinFile, config.bridge.configFile, loaded.runtime.model.grantsFile, loaded.host.legacy.bindingsFile, loaded.host.legacy.envFile, path.join(config.legacyRoot, '.env.proactive'), ...Object.values(services).flatMap(value => value.files || [])])];
        await atomic(path.join(directory, 'original-services.json'), JSON.stringify(services, null, 2) + '\n');
        for (const [index, file] of files.entries()) receipt.backups.push(await backup(file, path.join(directory, 'backups'), index));
        await save(); return { files: files.length, services: Object.keys(services).length };
      });
      await step('stop_gateway', async () => { await systemd.stop(config.services.gateway); await stopped([config.services.gateway]); });
      await step('drain_legacy', async () => {
        const deadline = now() + config.drainMs;
        for (let attempt = 0; attempt < 181; attempt++) {
          const journal = await json(config.bridge.journalPath);
          if (journal.version !== 1 || !journal.entries || Array.isArray(journal.entries)) throw new CutoverError('LEGACY_JOURNAL_INVALID');
          const processing = Object.values(journal.entries).filter(row => row.status === 'processing').length;
          if (!processing) return { processing: 0 };
          if (now() >= deadline) break; await wait(Math.min(1000, Math.max(1, deadline - now())));
        }
        throw new CutoverError('LEGACY_TURN_UNRESOLVED');
      });
      await step('stop_old_business', async () => { await systemd.stop(config.services.shadow); await systemd.stop(config.services.proactive); await stopped([config.services.shadow, config.services.proactive]); });
      await step('disable_old_business', async () => {
        for (const name of [config.services.shadow, config.services.proactive]) { await systemd.disable(name); if (['enabled', 'enabled-runtime'].includes((await systemd.describe(name)).unitFileState)) throw new CutoverError('LEGACY_SERVICE_STILL_ENABLED'); }
      });
      await step('stop_candidate', async () => { await systemd.stop(config.services.candidate); await stopped([config.services.candidate]); });
      const snapshot = await step('final_snapshot', async () => {
        // 中断留下的半份快照保留原地，每次未完成的重试使用新的目录。
        const outputDirectory = path.join(directory, 'stopped-snapshot-' + randomUUID());
        const report = await inspect({ legacyRoot: config.legacyRoot, outputDirectory, serviceNames: [config.services.gateway, config.services.shadow, config.services.proactive] });
        if (!report.unchangedDuringInspection) throw new CutoverError('STOPPED_SNAPSHOT_CHANGED');
        if (report.gaps?.some(gap => !['business_file_missing', 'inbound_sender_ownership_requires_verified_binding'].includes(gap.kind))) throw new CutoverError('STOPPED_SNAPSHOT_REQUIRES_REVIEW');
        const manifestFile = path.join(outputDirectory, 'private-manifest.json'); await finalOwner(await json(manifestFile), loaded.owner);
        return { manifestFile };
      });
      const preview = await step('fresh_preview', async () => {
        const report = await prepareImport({ runtimeConfig: config.runtimeConfig, hostConfig: config.hostConfig, ownerReceipt: config.ownerReceipt, legacyManifest: snapshot.manifestFile, outputDirectory: path.join(directory, 'import-preview') });
        if (report.requiresReview || report.unknownReceipts || report.activeReminders || !report.sourceStillCurrent) throw new CutoverError('FINAL_PREVIEW_REQUIRES_REVIEW');
        const plan = await json(report.planFile);
        if (plan.preview?.requiresReview || plan.digest !== report.planDigest) throw new CutoverError('FINAL_PREVIEW_REQUIRES_REVIEW');
        reminderHistory(plan); briefingPolicy(plan);
        return { planFile: report.planFile, digest: report.planDigest };
      });
      const plan = await json(preview.planFile), runtime = await context.getRuntime();
      await runtime.identity.assertStoredScope(loaded.owner.scope, { authorization: { kind: 'wechat', id: loaded.owner.bindingId } });
      await step('apply_import', async () => { await stopped([config.services.gateway, config.services.shadow, config.services.proactive, config.services.candidate]); receipt.appliedAt ||= new Date(now()).toISOString(); await save(); return applyPlan({ repository: runtime.repository, scope: loaded.owner.scope, plan, confirmed: true, appliedAt: receipt.appliedAt }); });
      await step('verify_import', async () => { const result = await verifyImport({ repository: runtime.repository, scope: loaded.owner.scope, plan }); if (!result.ok) throw new CutoverError('IMPORT_VERIFICATION_FAILED'); return { checked: result.checked }; });
      await step('reminder_handoff', async () => {
        await stopped([config.services.shadow, config.services.proactive, config.services.candidate]);
        const jobs = reminderHistory(plan), owner = { mode: 'prepared', epoch: receipt.runId, briefing: briefingPolicy(plan), route: { bindingId: loaded.owner.bindingId, receivingAccountId: loaded.owner.channel.receivingAccountId, platformUserId: loaded.owner.channel.platformUserId } };
        receipt.handoffIntent = { jobsHash: hash(jobs), ownerHash: hash(owner) }; await save();
        await runtime.repository.transaction(loaded.owner.scope, async tx => {
          for (const [id, data] of [['reminders', jobs], ['reminder_owner', owner]]) { const current = await tx.get('core_user', id); if (current && hash(current.data) !== hash(data)) throw new CutoverError('REMINDER_HANDOFF_CONFLICT'); if (!current) await tx.put('core_user', id, data); }
        });
        return { jobs: jobs.jobs.length, allSent: true, epoch: receipt.runId };
      });
      await step('configure_candidate', async () => {
        const value = await json(prepared.filename); await stopped([config.services.shadow, config.services.proactive, config.services.candidate]);
        for (const [file, content] of [[config.runtimeConfig, JSON.stringify(value.nextRuntime, null, 2) + '\n'], [value.grantsFile, JSON.stringify(value.nextGrants, null, 2) + '\n'], [config.bridge.configFile, JSON.stringify(value.bridge, null, 2) + '\n'], [config.gatewayDropinFile, value.gatewayDropin], [config.candidateDropinFile, value.candidateDropin]]) await atomic(file, content);
      });
      await step('reload_units', () => systemd.reload());
      await step('start_candidate', async () => { await oldDisabled(); await systemd.start(config.services.candidate); });
      await step('read_only_health', async () => {
        const value = await json(prepared.filename);
        const health = ports.health || (async () => {
          const transport = ports.fetch || globalThis.fetch, url = new URL(value.bridge.endpoint); url.pathname = '/health';
          // Type=simple先报告进程启动，再开始监听；只重试只读就绪检查，最多等待约15秒。
          let ready = false;
          for (let attempt = 0; attempt < 20; attempt++) {
            try { const response = await transport(url, { signal: AbortSignal.timeout(500), redirect: 'error' }); if (response.ok && (await response.json()).ok === true) { ready = true; break; } }
            catch { /* 服务尚未监听或响应超时，下一次仍只读取健康状态。 */ }
            if (attempt < 19) await wait(250);
          }
          if (!ready) return false;
          const owner = loaded.owner, messageId = 'cutover-read-only:' + receipt.runId, secret = await wechatSecretSource(value.nextRuntime.wechat)(owner.channel.receivingAccountId);
          const envelope = signWechatEnvelope({ receivingAccountId: owner.channel.receivingAccountId, platformUserId: owner.channel.platformUserId, conversationId: 'default', messageId, text: '连接核对', timestamp: now() }, secret);
          const bound = await transport(new URL(value.bridge.endpoint), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'wechat_status', input: { envelope } }), signal: AbortSignal.timeout(5000), redirect: 'error' });
          if (!bound.ok) return false; const body = await bound.json();
          return body.status === 'not_found' && body.messageId === messageId && body.conversationId === 'default';
        });
        if (!await health() || !(await systemd.describe(config.services.candidate)).active) throw new CutoverError('CANDIDATE_HEALTH_FAILED');
        await runtime.identity.assertStoredScope(loaded.owner.scope, { authorization: { kind: 'wechat', id: loaded.owner.bindingId } });
        for (const name of config.services.preserved) if ((await systemd.describe(name)).active !== receipt.originalServices[name].active) throw new CutoverError('MODEL_SERVICE_STATE_CHANGED');
        if (receipt.phases.activate_ownership?.status !== 'complete' && await businessChanged(context)) throw new CutoverError('CANDIDATE_ALREADY_ACCEPTED_BUSINESS');
        return { healthy: true, bindingVerified: true };
      }, true);
      await step('activate_ownership', async () => {
        await oldDisabled();
        if (!(await systemd.describe(config.services.candidate)).active) throw new CutoverError('CANDIDATE_HEALTH_FAILED');
        await runtime.identity.assertStoredScope(loaded.owner.scope, { authorization: { kind: 'wechat', id: loaded.owner.bindingId } });
        const current = await runtime.repository.read(loaded.owner.scope, 'core_user', 'reminder_owner');
        if (!current || current.data.epoch !== receipt.runId || !['prepared', 'candidate'].includes(current.data.mode)) throw new CutoverError('OWNER_ACTIVATION_CONFLICT');
        const active = { ...current.data, mode: 'candidate' }; receipt.handoffIntent.previousOwnerHash = hash(current.data); receipt.handoffIntent.ownerHash = hash(active); await save();
        await runtime.repository.transaction(loaded.owner.scope, async tx => { const row = await tx.get('core_user', 'reminder_owner'); if (!row || hash(row.data) !== hash(current.data)) throw new CutoverError('OWNER_ACTIVATION_CONFLICT'); if (row.data.mode !== 'candidate') await tx.put('core_user', row.id, active, { expectedRevision: row.revision }); });
      });
      await step('start_gateway', async () => { await oldDisabled(); if (!(await systemd.describe(config.services.candidate)).active) throw new CutoverError('CANDIDATE_HEALTH_FAILED'); await systemd.start(config.services.gateway); if (!(await systemd.describe(config.services.gateway)).active) throw new CutoverError('GATEWAY_START_FAILED'); });
      receipt.status = 'complete'; receipt.completedAt = now(); await save();
      return { ok: true, status: receipt.status, runId: receipt.runId, scope: loaded.owner.scope, originalCalendarFilesChanged: false, oldReminderExecutorStopped: true };
    });
  }

  // 恢复先停止新入站及候选API；收到新业务后只暂停并保存增量，绝不覆盖回旧JSON。
  async function recover() {
    return locked(async context => {
      const { receipt, step, save, loaded, stopped } = context;
      if (receipt.status === 'rolled_back') return { ok: true, status: 'rolled_back', replayed: true };
      if (!receipt.phases.stop_gateway) { receipt.status = 'cancelled'; await save(); return { ok: true, status: 'cancelled', servicesChanged: false }; }
      await step('recovery_stop', async () => { await systemd.stop(config.services.gateway); await systemd.stop(config.services.candidate); await stopped([config.services.gateway, config.services.candidate]); });
      await stopped([config.services.gateway, config.services.candidate]);
      const runtime = await context.getRuntime(), changed = await businessChanged(context);
      if (changed || receipt.status === 'requires_delta_reconciliation') {
        await step('pause_candidate_reminders', async () => { for (const name of [config.services.shadow, config.services.proactive]) { await systemd.stop(name); await systemd.disable(name); } await stopped([config.services.shadow, config.services.proactive]); await runtime.repository.transaction(loaded.owner.scope, async tx => { const row = await tx.get('core_user', 'reminder_owner'); if (row) await tx.put('core_user', row.id, { ...row.data, mode: 'paused' }, { expectedRevision: row.revision }); }); });
        receipt.status = 'requires_delta_reconciliation'; await save();
        return { ok: false, status: receipt.status, oldJsonRestored: false, oldExecutorsStarted: false };
      }
      await step('recovery_verify_old_sources', async () => {
        const snapshot = receipt.phases.final_snapshot?.data;
        if (snapshot) for (const file of (await json(snapshot.manifestFile)).files || []) if (createHash('sha256').update(await fs.readFile(file.path)).digest('hex') !== file.hash) throw new CutoverError('LEGACY_SOURCE_CHANGED');
      });
      await step('recovery_disable_candidate_reminders', async () => {
        const row = await runtime.repository.read(loaded.owner.scope, 'core_user', 'reminder_owner');
        if (!row) return;
        const legacy = { ...row.data, mode: 'legacy', epoch: receipt.runId + ':rolled-back' };
        receipt.rollbackIntent ||= { originalOwnerHash: hash(row.data), ownerHash: hash(legacy) }; await save();
        await runtime.repository.transaction(loaded.owner.scope, async tx => {
          const current = await tx.get('core_user', 'reminder_owner');
          if (!current || ![receipt.rollbackIntent.originalOwnerHash, receipt.rollbackIntent.ownerHash].includes(hash(current.data))) throw new CutoverError('RECOVERY_OWNER_CHANGED');
          if (hash(current.data) !== receipt.rollbackIntent.ownerHash) await tx.put('core_user', current.id, legacy, { expectedRevision: current.revision });
        });
      });
      await step('recovery_restore_configuration', async () => {
        const changed = new Set([config.runtimeConfig, config.gatewayDropinFile, config.candidateDropinFile, config.bridge.configFile, loaded.runtime.model.grantsFile]);
        const restorations = [];
        for (const file of receipt.backups) if (changed.has(file.path)) {
          const raw = file.existed ? await fs.readFile(file.backup) : undefined;
          if (raw && createHash('sha256').update(raw).digest('hex') !== file.hash) throw new CutoverError('BACKUP_HASH_MISMATCH');
          restorations.push({ file, raw });
        }
        for (const { file, raw } of restorations) {
          if (file.existed) await atomic(file.path, raw, file.mode);
          else try { await fs.unlink(file.path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        await systemd.reload();
      });
      await step('recovery_restore_enablement', async () => {
        for (const role of ['shadow', 'proactive']) { const name = config.services[role], state = receipt.originalServices[name]?.unitFileState; await systemd.restoreEnabled(name, state); if ((await systemd.describe(name)).unitFileState !== state) throw new CutoverError('LEGACY_ENABLEMENT_RESTORE_FAILED'); }
      });
      await step('recovery_start_legacy', async () => { for (const role of ['shadow', 'proactive', 'gateway']) if (receipt.originalServices[config.services[role]]?.active) await systemd.start(config.services[role]); });
      receipt.status = 'rolled_back'; await save(); return { ok: true, status: receipt.status, oldJsonOverwritten: false, candidateStopped: true };
    });
  }
  return { prepare: () => locked(async context => ({ ok: true, action: 'prepared_only', ...await artifacts(context), servicesChanged: false })), execute, recover };
}

// CLI默认prepare；execute与recover均需显式动作，当前研发过程不会自动运行真实切换。
async function main() {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--config' || args[2] !== '--action' || !['prepare', 'execute', 'recover'].includes(args[3])) throw new CutoverError('INVALID_ARGUMENT');
    const runner = createOwnerCutover(await json(absolute(args[1])));
    process.stdout.write(JSON.stringify(await runner[args[3]]()) + '\n');
  } catch (error) { process.stderr.write(JSON.stringify({ ok: false, code: error instanceof CutoverError ? error.code : 'CUTOVER_OPERATION_FAILED', message: '切换未完成，请保留服务器受限记录。' }) + '\n'); process.exitCode = 1; }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
