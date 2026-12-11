// 已配对日历完成同步后核对原微信提醒，只更新有来源与未发送证据的普通任务。
import { instant } from '../../calendar-connectors/time.mjs';
import { COLLECTIONS, scopeValue, canonical, hash } from './contracts.mjs';
import { all } from './store.mjs';
import { same, scan, deliveryProblem, jobProblem, oldStart, messageKey, buildReminderReplacement } from './reminder-contracts.mjs';

const USER = 'core_user', REMINDERS = 'reminders', AUDIT = 'mirror-reminder-reconciliations';

// 直接引用带有日历命名空间；旧原生编号必须只对应一个已保存的来源。
function mapping(job, links, refs, pairs) {
  const direct = [];
  for (const link of links) for (const side of ['left', 'right']) if (link.data[side + 'Id'] === job.eventId) direct.push({ link, side });
  if (direct.length) return { matches: direct, ambiguous: direct.length !== 1 };
  const sources = refs.filter(ref => ref.data.externalId === job.eventId), matches = [];
  for (const ref of sources) for (const link of links) for (const side of ['left', 'right']) if (link.data[side + 'Id'] === ref.id && pairs.get(link.data.pairId)?.data[side]?.calendarId === ref.data.calendarId) matches.push({ link, side });
  return { matches, ambiguous: matches.length > 0 && (sources.length !== 1 || matches.length !== 1) };
}
// 配对当前状态、冲突与待核对写入共同决定是否可以自动跟随。
function linkProblem(link, conflicts, operations) {
  if (!['linked', 'deleted'].includes(link.state)) return link.state === 'excluded' ? 'MIRROR_EXCLUDED' : 'MIRROR_NOT_SETTLED';
  if (conflicts.some(row => row.data.linkId === link.id && row.data.state === 'open')) return 'MIRROR_CONFLICT';
  if (operations.some(row => row.data.linkId === link.id && ['inflight', 'uncertain'].includes(row.data.state))) return 'MIRROR_WRITE_UNVERIFIED';
  return null;
}
// 宿主在可信scope中调用；所有映射来自同一持久仓库，不读取模型或聊天指定的来源。
export function createMirrorReminderReconciler({ repository, calendarDirectory, modules, clock = Date.now, maxSources = 20, maxJobs = 200 } = {}) {
  if (!repository?.read || !repository?.list || !repository?.transaction || !calendarDirectory?.bindAdapter || !modules?.reminders?.buildWechatReminderJobs || !modules.reminders.createMemoryWechatReminderStore || typeof clock !== 'function' || !Number.isInteger(maxSources) || maxSources < 1 || maxSources > 200 || !Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 2000) throw new TypeError('镜像提醒对账需要仓库、日历、原提醒模块与有效预算。');
  // 实际读取按原编号进行，日期窗口缺项、权限失败或不支持资源都保留未知。
  async function actual(scope, pair, side, eventId) {
    if (!eventId) return { kind: 'unknown' };
    try {
      const calendar = pair[side], method = pair.nativeSeriesVersion === 1 ? 'bindSyncAdapter' : 'bindAdapter';
      if (typeof calendarDirectory[method] !== 'function') return { kind: 'unknown' };
      const adapter = await calendarDirectory[method](scope, { target: calendar.calendarId, readTargets: [calendar.calendarId] });
      if (adapter.target?.timezone && adapter.target.timezone !== calendar.timezone) return { kind: 'unknown' };
      const result = await adapter.getEventStatus?.(eventId);
      if (result?.ok && result.status === 'absent' && result.definitive === true) return { kind: 'deleted' };
      if (result?.ok && result.status === 'present' && result.event?.id === eventId) { const value = canonical(result.event, calendar.timezone); return { kind: 'present', value, fingerprint: hash(value) }; }
    } catch { /* 无法证明当前来源时保留原任务，发送前核验仍会暂缓过期内容。 */ }
    return { kind: 'unknown' };
  }
  // 单轮预算只限制需要读取或修改的任务，已经与来源快照一致的提醒不重复请求供应商。
  async function reconcile(scope, pairId) {
    scope = scopeValue(scope);
    const now = clock(); if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('提醒核对时钟无效');
    const report = { scanned: 0, examined: 0, updated: 0, cancelled: 0, unchanged: 0, held: 0, skipped: 0, reasons: [] };
    // 原任务编号只用于本人核对，错误原因采用固定分类。
    const held = (job, code) => { report.held++; if (report.reasons.length < 200) report.reasons.push({ jobId: job.jobId, code }); };
    const [pairRecord, record, owner, product] = await Promise.all([repository.read(scope, COLLECTIONS.pairs, pairId), repository.read(scope, USER, REMINDERS), repository.read(scope, USER, 'reminder_owner'), repository.read(scope, 'product_account', 'self')]);
    if (!record) return report;
    if (!Array.isArray(record.data.jobs) || !Array.isArray(record.data.series) || !record.data.jobs.every(job => job && ['jobId','eventId','title','start'].every(key => typeof job[key] === 'string')) || !record.data.series.every(item => item && typeof item === 'object') || new Set(record.data.jobs.map(job => job.jobId)).size !== record.data.jobs.length) return { ...report, held: 1, reasons: [{ code: 'REMINDER_DOCUMENT_INVALID' }] };
    const pair = pairRecord?.data; report.scanned = record.data.jobs.length;
    if (!pair || pair.state !== 'active' || owner?.data.mode !== 'candidate' || product?.data.status === 'paused') return { ...report, held: 1, reasons: [{ code: 'REMINDER_OWNER_INACTIVE' }] };
    const [links, pairsList, refs, nativeRefs, conflicts, operations, deliveries] = await Promise.all([all(repository, scope, COLLECTIONS.links), all(repository, scope, COLLECTIONS.pairs), all(repository, scope, 'calendar-references'), pair.nativeSeriesVersion === 1 ? all(repository, scope, 'calendar-sync-references') : [], all(repository, scope, COLLECTIONS.conflicts), all(repository, scope, COLLECTIONS.operations), all(repository, scope, 'deliveries')]);
    // 两类快照可以指向同一来源；同日历同原编号只算一份证据，跨日历歧义仍保留。
    const sourceRefs = [...new Map([...refs, ...nativeRefs].map(row => [JSON.stringify([row.id, row.data.calendarId, row.data.externalId]), row])).values()];
    const pairs = new Map(pairsList.map(row => [row.id, row])), references = new Map((pair.nativeSeriesVersion === 1 ? nativeRefs : refs).map(row => [row.id, row])), reads = new Map(), proposals = [];
    let work = 0;
    for (const job of record.data.jobs) {
      if (job.todo) { report.skipped++; continue; }
      const found = mapping(job, links, sourceRefs, pairs), relevant = found.matches.filter(match => match.link.data.pairId === pairId);
      if (!relevant.length) { report.skipped++; continue; }
      report.examined++;
      if (found.ambiguous || relevant.length !== 1) { held(job, 'MIRROR_MAPPING_AMBIGUOUS'); continue; }
      const { link, side } = relevant[0], linkData = { ...link.data, id: link.id }, timezone = pair[side]?.timezone;
      const problem = await jobProblem(job, record.data.series, modules) || linkProblem(linkData, conflicts, operations) || deliveryProblem(job, deliveries);
      if (problem) { held(job, problem); continue; }
      let prior;
      try { if (typeof timezone !== 'string' || !timezone) throw Error(); prior = oldStart(job, timezone); }
      catch { held(job, 'REMINDER_TIMEZONE_UNVERIFIED'); continue; }
      // 只有快照摘要仍匹配本轮已提交的复制基线，才允许省略来源读取；旧缓存不能证明当前日程未改。
      const reference = references.get(link.data[side + 'Id']);
      if (link.data.state === 'linked' && reference?.data.calendarId === pair[side].calendarId) {
        try { const value = canonical(reference.data.snapshot, timezone); if (hash(value) === link.data[side + 'Fingerprint'] && value.title === job.title && value.start === prior) { report.unchanged++; continue; } } catch { /* 快照缺失时继续读取实际来源。 */ }
      }
      if (++work > maxJobs || !reads.has(link.id) && reads.size >= maxSources) { held(job, 'RECONCILE_BUDGET'); continue; }
      if (!reads.has(link.id)) reads.set(link.id, Promise.all(['left', 'right'].map(name => actual(scope, pair, name, link.data[name + 'Id']))));
      const [left, right] = await reads.get(link.id);
      if (left.kind === 'deleted' && right.kind === 'deleted' && link.data.state === 'deleted') { proposals.push({ job, link, side, kind: 'cancel' }); continue; }
      if (left.kind !== 'present' || right.kind !== 'present') { held(job, 'MIRROR_SOURCE_UNKNOWN'); continue; }
      if (left.fingerprint !== right.fingerprint) { held(job, 'MIRROR_SIDES_DIVERGED'); continue; }
      if (link.data.state !== 'linked' || left.fingerprint !== link.data.leftFingerprint || right.fingerprint !== link.data.rightFingerprint) { held(job, 'MIRROR_BASELINE_UNVERIFIED'); continue; }
      const source = side === 'left' ? left : right;
      if (source.value.title === job.title && source.value.start === prior) { report.unchanged++; continue; }
      const built = await buildReminderReplacement(job, source, timezone, now, modules);
      if (!built.next) { held(job, built.reason); continue; }
      proposals.push({ job, link, side, kind: 'update', next: built.next });
    }
    if (!proposals.length) return report;
    // 网络读取结束后，保存动作在同一个个人事务里重新核对任务、映射与所有投递事实。
    const committed = await repository.transaction(scope, async tx => {
      const currentPair = await tx.get(COLLECTIONS.pairs, pairId), current = await tx.get(USER, REMINDERS), currentOwner = await tx.get(USER, 'reminder_owner'), currentProduct = await tx.get('product_account', 'self');
      const result = { updated: 0, cancelled: 0, holds: [] };
      if (!current || !Array.isArray(current.data.jobs) || !Array.isArray(current.data.series) || !current.data.jobs.every(job => job && typeof job.jobId === 'string' && typeof job.title === 'string' && typeof job.start === 'string') || !same(currentPair?.data, pair) || !same(currentOwner?.data, owner.data) || currentProduct?.data.status === 'paused') { result.holds = proposals.map(item => ({ job: item.job, code: 'RECONCILE_STATE_CHANGED' })); return result; }
      const [liveConflicts, liveOperations, liveDeliveries] = await Promise.all([scan(tx, COLLECTIONS.conflicts), scan(tx, COLLECTIONS.operations), scan(tx, 'deliveries')]);
      const jobs = structuredClone(current.data.jobs), targetCounts = new Map();
      for (const proposal of proposals.filter(item => item.next)) targetCounts.set(proposal.next.jobId, (targetCounts.get(proposal.next.jobId) || 0) + 1);
      for (const proposal of proposals) {
        const index = jobs.findIndex(job => job.jobId === proposal.job.jobId), live = jobs[index], liveLink = await tx.get(COLLECTIONS.links, proposal.link.id);
        let problem = index < 0 || !same(live, proposal.job) || !same(liveLink?.data, proposal.link.data) ? 'REMINDER_CHANGED_CONCURRENTLY' : await jobProblem(live, current.data.series, modules) || linkProblem({ ...liveLink.data, id: liveLink.id }, liveConflicts, liveOperations) || deliveryProblem(live, liveDeliveries);
        if (!problem && proposal.next && (targetCounts.get(proposal.next.jobId) > 1 || jobs.some((other, otherIndex) => otherIndex !== index && (other.jobId === proposal.next.jobId || messageKey(other) === messageKey(proposal.next))))) problem = 'REMINDER_TARGET_EXISTS';
        if (!problem && proposal.next && instant(proposal.next.start, pair[proposal.side].timezone) <= clock()) problem = 'EVENT_ALREADY_STARTED';
        if (problem) { result.holds.push({ job: proposal.job, code: problem }); continue; }
        const id = 'reconcile_' + hash([pairId, proposal.link.id, current.revision, proposal.job, proposal.next || null]);
        await tx.put(AUDIT, id, { version: 1, pairId, linkId: proposal.link.id, jobId: proposal.job.jobId, eventId: proposal.job.eventId, state: proposal.kind === 'cancel' ? 'cancelled' : 'updated', before: proposal.job, after: proposal.next || null, at: new Date(clock()).toISOString() }, { expectedRevision: 0 });
        if (proposal.kind === 'cancel') { jobs.splice(index, 1); result.cancelled++; } else { jobs[index] = proposal.next; result.updated++; }
      }
      if (result.updated || result.cancelled) await tx.put(USER, REMINDERS, { ...current.data, jobs }, { expectedRevision: current.revision });
      return result;
    });
    report.updated += committed.updated; report.cancelled += committed.cancelled; for (const item of committed.holds) held(item.job, item.code);
    return report;
  }
  return { reconcile };
}
