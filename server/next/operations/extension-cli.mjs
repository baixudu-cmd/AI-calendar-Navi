// 管理员CLI单独装配告警及异地归档，不向业务HTTP或模型开放这些能力。
import path from 'node:path';
import { OperationError, readPrivateJson, validatePlan } from './contracts.mjs';
import { createHealthAlerts } from './alerts.mjs';
import { createAdminReceiver } from './admin-receiver.mjs';
import { createOffsiteBackups } from './offsite.mjs';
import { createOffsiteStore } from './offsite-store.mjs';
import { verifyRecovery } from './recovery.mjs';
// 没有目的地时只整理本地出站箱，不假装管理员收到了通知。
export async function notifyHealth(plan, report, { alertsFactory = createHealthAlerts, receiverFactory = createAdminReceiver } = {}) { if (!plan.alerts)
    return report; const alerts = alertsFactory(plan.alerts); try {
    await alerts.record(report);
    const status = plan.alerts.receiverFile ? await alerts.drain(await receiverFactory(plan.alerts.receiverFile)) : await alerts.status();
    return { ...report, ...(status.unknown ? { status: 'unknown', unknown: (report.unknown || 0) + status.unknown } : {}), alerts: status };
}
catch (error) {
    return { ...report, status: 'failed', failed: report.failed + 1, alerts: { status: 'failed', code: error instanceof OperationError ? error.code : 'ALERT_OPERATIONS_FAILED' } };
} }
// 本地一致备份已恢复服务后才上传密文，异地失败不会抹掉本地备份完成事实。
export async function publishBackup(plan, result, { serviceFactory = backups, notify = notifyHealth, clock = Date.now } = {}) { if (!plan.offsite)
    return result; if (!plan.offsite.endpointFile || !plan.offsite.publicKeyFile)
    return { ...result, offsite: { status: 'configuration_required' } }; try {
    const service = await serviceFactory(plan), offsite = await service.publish(path.join(plan.backupDirectory, result.backupId));
    return notify(plan, { ...result, offsite, checkedAt: clock(), checks: [{ kind: 'backup', name: 'offsite', status: 'passed' }] });
}
catch (error) {
    const code = error instanceof OperationError ? error.code : 'OFFSITE_OPERATIONS_FAILED';
    return notify(plan, { ...result, status: 'failed', failed: result.failed + 1, localBackupComplete: true, offsite: { status: 'unknown', code }, checkedAt: clock(), checks: [{ kind: 'backup', name: 'offsite', status: 'failed', code }] });
} }
// 只读取当前运维计划的存储目的地，不能由调用参数另外指定上传地址。
async function backups(plan) { if (!plan.offsite)
    throw new OperationError('OFFSITE_CONFIGURATION_REQUIRED'); const store = plan.offsite.endpointFile ? await createOffsiteStore(plan.offsite.endpointFile) : undefined; return createOffsiteBackups({ ...plan.offsite, sourceBackupDirectory: plan.backupDirectory }, { store }); }
// 可选本地清理必须显式传入固定标记，默认只列计划或处理远端副本。
function localFlag(value) { if (value !== undefined && value !== '--local')
    throw new OperationError('INVALID_OPERATIONS_COMMAND'); return value === '--local'; }
// 每条扩展命令都有固定参数数目，私钥文件只在管理员恢复命令中读取。
export async function extendedCommand(command, values, {backupFactory=backups,verify=verifyRecovery}={}) {
    if (!['alerts-status', 'alerts-drain', 'alerts-reconcile', 'offsite-status', 'offsite-publish', 'offsite-fetch', 'offsite-recover', 'offsite-retention', 'offsite-prune', 'offsite-references', 'offsite-release-reference'].includes(command))
        return undefined;
    if (!values.length)
        throw new OperationError('INVALID_OPERATIONS_COMMAND');
    const plan = validatePlan(await readPrivateJson(values[0]));
    if (command.startsWith('alerts-')) {
        if (!plan.alerts)
            throw new OperationError('ALERTS_NOT_CONFIGURED');
        const service = createHealthAlerts(plan.alerts);
        if (command === 'alerts-status' && values.length === 1)
            return service.status();
        if (command === 'alerts-drain' && values.length === 1)
            return plan.alerts.receiverFile ? service.drain(await createAdminReceiver(plan.alerts.receiverFile)) : service.status();
        if (command === 'alerts-reconcile' && values.length === 4)
            return service.reconcile({ deliveryId: values[1], outcome: values[2], proofId: values[3] });
    }
    else {
        const service = await backupFactory(plan);
        if (command === 'offsite-status' && values.length === 1)
            return service.status();
        if (command === 'offsite-references' && values.length === 1)
            return service.references();
        if (command === 'offsite-release-reference' && values.length === 4)
            return service.releaseReference({ backupId: values[1], referenceId: values[2], proofId: values[3] });
        if (command === 'offsite-publish' && values.length === 2) {
            if (path.dirname(values[1]) !== plan.backupDirectory)
                throw new OperationError('OFFSITE_SOURCE_DIRECTORY_MISMATCH');
            return service.publish(values[1]);
        }
        if (command === 'offsite-retention' && values.length >= 1 && values.length <= 2)
            return service.retention({ local: localFlag(values[1]) });
        if (command === 'offsite-prune' && values.length >= 2 && values.length <= 3)
            return service.prune({ planId: values[1], local: localFlag(values[2]) });
        if (command === 'offsite-fetch' && values.length === 4)
            return service.recover({ backupId: values[1], privateKeyFile: values[2], restoreDirectory: values[3] });
        if (command === 'offsite-recover' && values.length === 5)
            return service.recover({ backupId: values[1], privateKeyFile: values[2], restoreDirectory: values[3], verifyRestored: async (archiveDirectory) => verify({ archiveDirectory, targetDatabase: await readPrivateJson(values[4]), restoreDirectory: path.join(values[3], 'verified-target') }) });
    }
    throw new OperationError('INVALID_OPERATIONS_COMMAND');
}
