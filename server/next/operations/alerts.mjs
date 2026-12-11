// 健康告警使用独立私有出站箱；同故障去重，未知投递等待证明，绝不进入日程微信。
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { alertsConfig, OperationError } from './contracts.mjs';
import { readState, strictPrivateDirectory } from './private-state.mjs';
import { withHostLock, writeDurableJournal } from './backup-journal.mjs';
const KINDS = ['service', 'role', 'certificate', 'disk', 'database', 'heartbeat', 'backup'];
// 配置只允许私有出站目录、独立接收端和有界重试，不接受业务身份或消息正文。
export { alertsConfig } from './contracts.mjs';
// 只投影固定探针分类；任何额外异常正文、地址、凭据都不会进入出站箱。
function checks(report) { if (!Array.isArray(report?.checks) || report.checks.length > 1000 || !Number.isSafeInteger(report.checkedAt) || report.checkedAt < 0)
    throw new OperationError('INVALID_ALERT_REPORT'); const seen = new Set(); return report.checks.map(row => { if (!KINDS.includes(row.kind) || !['passed', 'failed', 'unknown'].includes(row.status) || row.name !== undefined && !/^[A-Za-z0-9_.:-]{1,120}$/.test(row.name) || row.status !== 'passed' && !/^[A-Z][A-Z0-9_]{0,79}$/.test(row.code || ''))
    throw new OperationError('INVALID_ALERT_REPORT'); const key = createHash('sha256').update(JSON.stringify([row.kind, row.name || ''])).digest('hex'); if (seen.has(key))
    throw new OperationError('INVALID_ALERT_REPORT'); seen.add(key); return { key, kind: row.kind, ...(row.name ? { name: row.name } : {}), status: row.status, ...(row.status === 'passed' ? {} : { code: row.code }) }; }); }
// 损坏的私有记录不能把任意正文伪装成分类投递。
function validateState(state) { if (state.version !== 1 || !state.incidents || Array.isArray(state.incidents) || Object.keys(state.incidents).length > 10000 || !Array.isArray(state.outbox) || state.outbox.length > 10000)
    throw new OperationError('INVALID_ALERT_STATE'); for (const [key, row] of Object.entries(state.incidents)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(row.observedAt))
        throw new OperationError('INVALID_ALERT_STATE');
    checks({ checkedAt: row.observedAt, checks: [row] });
} const ids = new Set(); for (const row of state.outbox) {
    if (!/^[a-f0-9-]{36}$/.test(row.deliveryId || '') || ids.has(row.deliveryId) || !/^[a-f0-9]{64}$/.test(row.incidentKey || '') || !Number.isSafeInteger(row.generation) || row.generation < 1 || !['fault', 'recovered'].includes(row.event) || !['pending', 'sending', 'unknown', 'delivered'].includes(row.status) || !Number.isSafeInteger(row.attempts) || row.attempts < 0 || !Number.isSafeInteger(row.nextAttemptAt) || row.nextAttemptAt < 0)
        throw new OperationError('INVALID_ALERT_STATE');
    checks({ checkedAt: row.observedAt, checks: [{ ...row, status: row.event === 'recovered' ? 'passed' : 'failed' }] });
    ids.add(row.deliveryId);
} }
// 私有JSON始终整份原子更新；持有内核锁期间不会有第二个宿主同时认领发送。
async function transaction(config, lock, fn) { await strictPrivateDirectory(config.directory, { create: true }); return lock(config.directory, async () => { const file = path.join(config.directory, 'alerts.json'); let state; try {
    state = await readState(file);
}
catch (error) {
    if (error.code !== 'ENOENT')
        throw error;
    state = { version: 1, incidents: {}, outbox: [] };
} validateState(state); return fn(state, () => writeDurableJournal(file, state)); }); }
// 只提供计数和分类，不把接收地址或私有出站箱正文写到公共结果。
function summary(state, configured) { return { status: configured ? 'ready' : 'receiver_required', queued: state.outbox.filter(row => row.status === 'pending').length, unknown: state.outbox.filter(row => ['sending', 'unknown'].includes(row.status)).length, delivered: state.outbox.filter(row => row.status === 'delivered').length, active: Object.values(state.incidents).filter(row => row.status !== 'passed').length }; }
// 健康变化先落盘；发送失败不会抹掉故障或恢复事实。
export function createHealthAlerts(rawConfig, { lock = withHostLock, clock = Date.now, id = randomUUID } = {}) {
    const config = alertsConfig(rawConfig);
    return {
        // 先保存探针变化，任何未送记录都不能被容量淘汰。
        async record(report) { const rows = checks(report); return transaction(config, lock, async (state, save) => { const incidentCopy = structuredClone(state.incidents), boxCopy = structuredClone(state.outbox); for (const row of rows) {
            const prior = state.incidents[row.key];
            if (prior?.observedAt > report.checkedAt)
                continue;
            if (prior?.status === row.status && prior?.code === row.code) {
                prior.observedAt = report.checkedAt;
                continue;
            }
            if (!prior && row.status === 'passed') {
                state.incidents[row.key] = { ...row, observedAt: report.checkedAt };
                continue;
            }
            const generation = (prior?.generation || 0) + 1, deliveryId = id();
            if (!/^[a-f0-9-]{36}$/.test(deliveryId))
                throw new OperationError('INVALID_ALERT_ID');
            state.incidents[row.key] = { ...row, generation, observedAt: report.checkedAt };
            state.outbox.push({ deliveryId, incidentKey: row.key, generation, kind: row.kind, ...(row.name ? { name: row.name } : {}), event: row.status === 'passed' ? 'recovered' : 'fault', ...(row.code ? { code: row.code } : {}), observedAt: report.checkedAt, status: 'pending', attempts: 0, nextAttemptAt: report.checkedAt });
        } while (state.outbox.length > config.maxQueued) {
            const index = state.outbox.findIndex(row => row.status === 'delivered');
            if (index < 0) {
                state.incidents = incidentCopy;
                state.outbox = boxCopy;
                throw new OperationError('ALERT_OUTBOX_FULL');
            }
            state.outbox.splice(index, 1);
        } await save(); return summary(state, !!config.receiverFile); }); },
        // 只报告出站箱和活动故障的数量。
        async status() { return transaction(config, lock, async (state) => summary(state, !!config.receiverFile)); },
        // 持久领取发送资格，未知结果阻止自动重投和同探针后项。
        async drain(send, { limit = 20 } = {}) {
            if (typeof send !== 'function' || !Number.isInteger(limit) || limit < 1 || limit > 100)
                throw new OperationError('INVALID_ALERT_TRANSPORT');
            return transaction(config, lock, async (state, save) => {
                const at = clock();
                if (!Number.isSafeInteger(at) || at < 0)
                    throw new OperationError('INVALID_OPERATIONS_CLOCK');
                for (const row of state.outbox)
                    if (row.status === 'sending') {
                        row.status = 'unknown';
                        row.codeAfterAttempt = 'ALERT_PROCESS_INTERRUPTED';
                    }
                await save();
                let sent = 0, retryable = 0, unknown = 0;
                for (const row of state.outbox.filter(row => row.status === 'pending' && row.nextAttemptAt <= at).slice(0, limit)) { // 同一探针先发故障再发恢复，未知故障不能被后续恢复越过。
                    if (state.outbox.some(prior => prior.incidentKey === row.incidentKey && prior.generation < row.generation && prior.status !== 'delivered'))
                        continue;
                    row.status = 'sending';
                    row.attempts++;
                    await save();
                    let result;
                    try {
                        result = await send({ deliveryId: row.deliveryId, kind: row.kind, ...(row.name ? { name: row.name } : {}), event: row.event, ...(row.code ? { code: row.code } : {}), observedAt: row.observedAt });
                    }
                    catch {
                        result = { outcome: 'unknown' };
                    }
                    if (result?.deliveryId === row.deliveryId && result.outcome === 'delivered') {
                        row.status = 'delivered';
                        row.deliveredAt = clock();
                        sent++;
                    }
                    else if (result?.deliveryId === row.deliveryId && result.outcome === 'not_delivered') {
                        row.status = 'pending';
                        row.nextAttemptAt = at + config.retryMs;
                        retryable++;
                    }
                    else {
                        row.status = 'unknown';
                        unknown++;
                    }
                    await save();
                }
                return { ...summary(state, true), sent, retryable, newUnknown: unknown };
            });
        },
        // 管理员依据明确接收证明修正未知投递。
        async reconcile({ deliveryId, outcome, proofId }) { if (!/^[a-f0-9-]{36}$/.test(deliveryId || '') || !['delivered', 'not_delivered'].includes(outcome) || !/^[-A-Za-z0-9_.:]{1,160}$/.test(proofId || ''))
            throw new OperationError('INVALID_ALERT_PROOF'); return transaction(config, lock, async (state, save) => { const row = state.outbox.find(row => row.deliveryId === deliveryId); if (!row || !['unknown', 'sending'].includes(row.status))
            throw new OperationError('ALERT_RECONCILIATION_NOT_REQUIRED'); row.proofId = proofId; row.status = outcome === 'delivered' ? 'delivered' : 'pending'; row.nextAttemptAt = clock() + config.retryMs; await save(); return summary(state, !!config.receiverFile); }); },
    };
}
