// 原生日历被外部设备直接修改后，核对有唯一持久来源的原提醒；旧桥和镜像提醒沿用各自流程。
import { scopeValue, canonical, hash, COLLECTIONS } from './contracts.mjs';
import { all } from './store.mjs';
import { same, scan, deliveryProblem, jobProblem, oldStart, messageKey, buildReminderReplacement } from './reminder-contracts.mjs';

const USER = 'core_user', JOBS = 'reminders', AUDIT = 'direct-reminder-reconciliations';

// 只处理已经登记的正常账户，旧借用桥不能因缺少新协议能力而被停止。
async function inventory(repository, scope) {
  const [refs, directories, accounts, links] = await Promise.all(['calendar-references', 'calendar-directories', 'calendar-accounts', COLLECTIONS.links].map(name => all(repository, scope, name)));
  return { refs, directories: new Map(directories.map(row => [row.id, row])), accounts: new Map(accounts.map(row => [row.id, row])), links };
}
// 原生编号只有一个来源时才可使用，镜像关系不能被直接来源核对绕过。
function locate(job, state) {
  const refs = state.refs.filter(row => row.id === job.eventId || row.data.externalId === job.eventId);
  const accountFor = row => { const directory = state.directories.get(row.data.calendarId); return directory && state.accounts.get(directory.data.accountId); };
  if (!refs.length || refs.every(row => accountFor(row)?.data.mode === 'legacy')) return { managed: false };
  const registered = refs.filter(row => ['credentials', 'borrowed'].includes(accountFor(row)?.data.mode));
  if (!registered.length) return { managed: true, reason: 'DIRECT_SOURCE_UNAVAILABLE' };
  if (refs.length !== 1 || registered.length !== 1) return { managed: true, reason: 'DIRECT_SOURCE_AMBIGUOUS' };
  const ref = registered[0], directory = state.directories.get(ref.data.calendarId), account = state.accounts.get(directory.data.accountId);
  if (state.links.some(row => [row.data.leftId, row.data.rightId].includes(ref.id) || [row.data.leftId, row.data.rightId].includes(job.eventId))) return { managed: false, mirrored: true };
  if (directory.data.enabled === false || account.data.enabled === false || !['feishu', 'caldav'].includes(directory.data.provider)) return { managed: true, reason: 'DIRECT_SOURCE_UNAVAILABLE' };
  if (ref.data.kind && ref.data.kind !== 'event' || ref.data.seriesReferenceId || ref.data.snapshot?.recurrence || ref.data.snapshot?.seriesId || ref.data.snapshot?.recurrenceId) return { managed: true, reason: 'DIRECT_RECURRING_SOURCE' };
  return { managed: true, ref, directory, account };
}
// 每次查询读取真实资源，日期窗口缺项和本地deleted标志都不能代替供应商删除证明。
async function actual(calendarDirectory, scope, source) {
  try {
    const adapter = await calendarDirectory.bindAdapter(scope, { target: source.directory.id, readTargets: [source.directory.id] });
    const result = await adapter.getEventStatus?.(source.ref.id);
    if (result?.ok && result.status === 'absent' && result.definitive === true) return { kind: 'deleted' };
    if (result?.ok && result.status === 'present' && result.event?.id === source.ref.id) { const value = canonical(result.event, source.directory.data.timezone); return { kind: 'present', value, fingerprint: hash(value) }; }
  } catch { /* 未知来源保留原任务，发送前检查继续暂缓。 */ }
  return { kind: 'unknown' };
}
// 对话提醒和外部设备共用同一个来源检查，原提前量和未知发送记录不会被重建。
export function createDirectReminderService({ repository, calendarDirectory, modules, clock = Date.now, maxSources = 20, maxJobs = 100, lookAheadMs = 7 * 86400000, lookBehindMs = 2 * 86400000 } = {}) {
  if (!repository?.read || !repository?.list || !repository?.transaction || !calendarDirectory?.bindAdapter || !modules?.reminders?.buildWechatReminderJobs || !modules.reminders.createMemoryWechatReminderStore || typeof clock !== 'function' || !Number.isInteger(maxSources) || maxSources < 1 || maxSources > 200 || !Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 2000 || !Number.isSafeInteger(lookAheadMs) || lookAheadMs < 0 || lookAheadMs > 31 * 86400000 || !Number.isSafeInteger(lookBehindMs) || lookBehindMs < 0 || lookBehindMs > 31 * 86400000) throw new TypeError('直接来源提醒核对需要仓库、日历和有效预算。');
  // 时钟只能取自宿主，不接受模型或设备提交的扫描时间。
  function now() { const value = clock(); if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('提醒核对时钟无效'); return value; }
  // 发送前只核对来源事实，不在已领取的发送流程里改写任务。
  async function checkSource(scope, job) {
    try {
      scope = scopeValue(scope); const found = locate(job, await inventory(repository, scope));
      if (!found.managed) return { allow: true };
      if (found.reason) return { allow: false, reason: found.reason };
      const source = await actual(calendarDirectory, scope, found);
      if (source.kind !== 'present') return { allow: false, reason: source.kind === 'deleted' ? 'DIRECT_SOURCE_DELETED' : 'DIRECT_SOURCE_UNKNOWN' };
      if (source.value.title !== job.title || source.value.start !== oldStart(job, found.directory.data.timezone)) return { allow: false, reason: 'DIRECT_SOURCE_CHANGED' };
      return { allow: true };
    } catch { return { allow: false, reason: 'DIRECT_SOURCE_UNKNOWN' }; }
  }
  // 每次先有限核对近期尚未发送的原提醒，不给新日程或复制副本自动增加提醒。
  async function reconcile(scope) {
    scope = scopeValue(scope); const at = now(), report = { scanned: 0, examined: 0, updated: 0, cancelled: 0, unchanged: 0, held: 0, skipped: 0, reasons: [] };
    const [record, owner, product] = await Promise.all([repository.read(scope, USER, JOBS), repository.read(scope, USER, 'reminder_owner'), repository.read(scope, 'product_account', 'self')]);
    if (!record) return report;
    if (!Array.isArray(record.data.jobs) || !Array.isArray(record.data.series) || record.data.jobs.some(job => !job || typeof job.jobId !== 'string') || new Set(record.data.jobs.map(job => job.jobId)).size !== record.data.jobs.length) return { ...report, held: 1, reasons: [{ code: 'REMINDER_DOCUMENT_INVALID' }] };
    if (owner?.data.mode !== 'candidate' || product?.data.status === 'paused') return { ...report, held: 1, reasons: [{ code: 'REMINDER_OWNER_INACTIVE' }] };
    report.scanned = record.data.jobs.length;
    const state = await inventory(repository, scope), deliveries = await all(repository, scope, 'deliveries'), reads = new Map(), proposals = [];
    // 原因只包含内部编号与固定分类，不携带日程正文或供应商错误。
    const hold = (job, code) => { report.held++; if (report.reasons.length < maxJobs) report.reasons.push({ jobId: job.jobId, code }); };
    for (const job of [...record.data.jobs].sort((a,b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))) {
      if (job.todo) { report.skipped++; continue; }
      const dueAt = Date.parse(job.dueAt);
      if (!['pending', 'failed'].includes(job.status) || !Number.isFinite(dueAt) || dueAt < at - lookBehindMs || dueAt > at + lookAheadMs) { report.skipped++; continue; }
      const found = locate(job, state); if (!found.managed) { report.skipped++; continue; }
      if (++report.examined > maxJobs || !reads.has(found.ref?.id) && reads.size >= maxSources) { hold(job, 'RECONCILE_BUDGET'); continue; }
      if (found.reason) { hold(job, found.reason); continue; }
      const problem = await jobProblem(job, record.data.series, modules) || deliveryProblem(job, deliveries);
      if (problem) { hold(job, problem); continue; }
      let start; try { start = oldStart(job, found.directory.data.timezone); } catch { hold(job, 'REMINDER_TIMEZONE_UNVERIFIED'); continue; }
      if (!reads.has(found.ref.id)) reads.set(found.ref.id, actual(calendarDirectory, scope, found));
      const source = await reads.get(found.ref.id);
      if (source.kind === 'unknown') { hold(job, 'DIRECT_SOURCE_UNKNOWN'); continue; }
      if (source.kind === 'present' && source.value.title === job.title && source.value.start === start) { report.unchanged++; continue; }
      const currentRef = await repository.read(scope, 'calendar-references', found.ref.id);
      if (!currentRef || currentRef.data.calendarId !== found.directory.id || currentRef.data.externalId !== found.ref.data.externalId) { hold(job, 'DIRECT_REFERENCE_CHANGED'); continue; }
      if (source.kind === 'deleted') { proposals.push({ job, found: { ...found, ref: currentRef }, kind: 'cancel' }); continue; }
      const built = await buildReminderReplacement(job, source, found.directory.data.timezone, at, modules);
      if (!built.next) { hold(job, built.reason); continue; }
      proposals.push({ job, found: { ...found, ref: currentRef }, kind: 'update', next: built.next });
    }
    if (!proposals.length) return report;
    // 网络结束后同一事务复查任务、来源归属、镜像关系和投递事实，保护并发改期与发送。
    const result = await repository.transaction(scope, async tx => {
      const current = await tx.get(USER, JOBS), currentOwner = await tx.get(USER, 'reminder_owner'), currentProduct = await tx.get('product_account', 'self'), result = { updated: 0, cancelled: 0, held: [] };
      if (!current || !Array.isArray(current.data.jobs) || !Array.isArray(current.data.series) || !same(currentOwner?.data, owner.data) || currentProduct?.data.status === 'paused') return { ...result, held: proposals.map(item => ({ job: item.job, code: 'RECONCILE_STATE_CHANGED' })) };
      const [liveDeliveries, liveLinks] = await Promise.all([scan(tx, 'deliveries'), scan(tx, COLLECTIONS.links)]), jobs = structuredClone(current.data.jobs), targets = new Map();
      for (const item of proposals.filter(item => item.next)) targets.set(item.next.jobId, (targets.get(item.next.jobId) || 0) + 1);
      for (const item of proposals) {
        const index = jobs.findIndex(job => job.jobId === item.job.jobId), job = jobs[index], ref = await tx.get('calendar-references', item.found.ref.id), directory = await tx.get('calendar-directories', item.found.directory.id), account = await tx.get('calendar-accounts', item.found.account.id);
        let problem = index < 0 || !same(job, item.job) || !same(ref?.data, item.found.ref.data) || !same(directory?.data, item.found.directory.data) || !same(account?.data, item.found.account.data) ? 'REMINDER_CHANGED_CONCURRENTLY' : await jobProblem(job, current.data.series, modules) || deliveryProblem(job, liveDeliveries);
        if (!problem && liveLinks.some(row => [row.data.leftId, row.data.rightId].includes(item.found.ref.id) || [row.data.leftId, row.data.rightId].includes(job.eventId))) problem = 'DIRECT_SOURCE_NOW_MIRRORED';
        if (!problem && item.next && (targets.get(item.next.jobId) > 1 || jobs.some((other, otherIndex) => otherIndex !== index && (other.jobId === item.next.jobId || messageKey(other) === messageKey(item.next))))) problem = 'REMINDER_TARGET_EXISTS';
        if (!problem && item.next && Date.parse(item.next.dueAt) + item.next.leadMinutes * 60000 <= now()) problem = 'EVENT_ALREADY_STARTED';
        if (problem) { result.held.push({ job: item.job, code: problem }); continue; }
        const id = 'reconcile_' + hash([item.found.ref.id, current.revision, item.job, item.next || null]);
        await tx.put(AUDIT, id, { version: 1, referenceId: item.found.ref.id, calendarId: item.found.directory.id, jobId: job.jobId, state: item.kind === 'cancel' ? 'cancelled' : 'updated', before: job, after: item.next || null, at: new Date(now()).toISOString() }, { expectedRevision: 0 });
        if (item.kind === 'cancel') { jobs.splice(index, 1); result.cancelled++; } else { jobs[index] = item.next; result.updated++; }
      }
      if (result.updated || result.cancelled) await tx.put(USER, JOBS, { ...current.data, jobs }, { expectedRevision: current.revision });
      return result;
    });
    report.updated += result.updated; report.cancelled += result.cancelled; for (const item of result.held) hold(item.job, item.code); return report;
  }
  return { checkSource, reconcile };
}
