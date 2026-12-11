// 异地归档在独立日志记录可信密文摘要；上传、取回、解密验证与保留期清理分开确认。
import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { offsiteConfig, OperationError, absolute } from './contracts.mjs';
import { verifyArchive, fileDigest } from './files.mjs';
import { withHostLock, writeDurableJournal } from './backup-journal.mjs';
import { readState, strictPrivateDirectory } from './private-state.mjs';
import { sealArchive, openArchive } from './encrypted-archive.mjs';
import { objectId } from './offsite-store.mjs';
// 恢复材料由管理员外部保管；未配置公钥或目的地时明确未就绪，不创建假异地副本。
export { offsiteConfig } from './contracts.mjs';
// 密钥文件仅在宿主读取，拒绝符号链接和宽权限；不进入状态或返回摘要。
export async function readArchiveKey(filename) { absolute(filename); await strictPrivateDirectory(path.dirname(filename)); let handle; try {
    handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.mode & 0o077 || info.size > 65536)
        throw new OperationError('ARCHIVE_KEY_UNAVAILABLE');
    return await handle.readFile('utf8');
}
catch {
    throw new OperationError('ARCHIVE_KEY_UNAVAILABLE');
}
finally {
    await handle?.close();
} }
// 所有状态更新共用现有宿主锁与fsync，不按远端返回内容改写本机可信摘要。
async function transaction(config, lock, fn) { await strictPrivateDirectory(config.directory, { create: true }); return lock(config.directory, async () => { const filename = path.join(config.directory, 'offsite.json'); let state; try {
    state = await readState(filename);
}
catch (error) {
    if (error.code !== 'ENOENT')
        throw error;
    state = { version: 1, records: {} };
} validateState(state); return fn(state, () => writeDurableJournal(filename, state)); }); }
// 下载临时路径只在本次私有目录生成，摘要检查成功后才允许解密。
async function downloaded(config, store, id, record, fn) { const temporary = await fs.mkdtemp(path.join(config.directory, '.download-')), filename = path.join(temporary, 'archive.navi'); try {
    const result = await store.get(id, filename, record);
    if (result.notFound)
        throw new OperationError('OFFSITE_OBJECT_MISSING');
    const actual = await fileDigest(filename);
    if (actual.size !== record.size || actual.sha256 !== record.sha256)
        throw new OperationError('ENCRYPTED_ARCHIVE_DIGEST_MISMATCH');
    return await fn(filename);
}
finally {
    await fs.rm(temporary, { recursive: true, force: true });
} }
// 同一备份编号只能指向同一份清单；来源改动不能覆盖已经上传的历史副本。
export function createOffsiteBackups(rawConfig, { store, lock = withHostLock, clock = Date.now } = {}) {
    const config = offsiteConfig(rawConfig);
    return {
        // 验证来源后上传密文并取回核对，固定同编号历史。
        async publish(archiveDirectory) { if (!store || !config.publicKeyFile)
            throw new OperationError('OFFSITE_CONFIGURATION_REQUIRED'); const id = objectId(path.basename(archiveDirectory)); if (config.sourceBackupDirectory && path.dirname(archiveDirectory) !== config.sourceBackupDirectory)
            throw new OperationError('OFFSITE_SOURCE_DIRECTORY_MISMATCH'); const manifest = await verifyArchive(archiveDirectory), manifestSha256 = (await fileDigest(path.join(archiveDirectory, 'manifest.json'))).sha256; if (!Number.isSafeInteger(manifest.createdAt) || manifest.createdAt < 0)
            throw new OperationError('INVALID_ARCHIVE_CREATED_AT'); return transaction(config, lock, async (state, save) => { let row = state.records[id]; if (row && row.manifestSha256 !== manifestSha256)
            throw new OperationError('OFFSITE_BACKUP_CONFLICT'); if (row?.deletedAt)
            throw new OperationError('OFFSITE_BACKUP_ALREADY_REMOVED'); const encryptedFile = path.join(config.directory, id + '.navi'); if (!row) {
            if (Object.keys(state.records).length >= 10000)
                throw new OperationError('OFFSITE_INDEX_FULL');
            const sealed = await sealArchive({ archiveDirectory, outputFile: encryptedFile, publicKeyPem: await readArchiveKey(config.publicKeyFile), maxBytes: config.maxArchiveBytes });
            row = state.records[id] = { id, createdAt: manifest.createdAt, manifestSha256, ...sealed, maxArchiveBytes:config.maxArchiveBytes, status: 'prepared' };
            await save();
        } const actual = await fileDigest(encryptedFile); if (actual.sha256 !== row.sha256 || actual.size !== row.size)
            throw new OperationError('ENCRYPTED_ARCHIVE_DIGEST_MISMATCH'); row.status = 'uploading'; await save(); try {
            await store.put(id, encryptedFile, row);
            await downloaded(config, store, id, row, async () => { });
            row.status = 'remote_verified';
            row.remoteVerifiedAt = clock();
            await save();
            return { status: 'remote_verified', backupId: id, recoveryVerified: !!row.recoveryVerifiedAt };
        }
        catch (error) {
            row.status = 'unknown';
            await save();
            throw error;
        } }); },
        // 先固定恢复引用，再解密核对，并由受限恢复器授予完整证明。
        async recover({ backupId, privateKeyFile, restoreDirectory, verifyRestored }) { const id = objectId(backupId); if (!store)
            throw new OperationError('OFFSITE_CONFIGURATION_REQUIRED'); return transaction(config, lock, async (state, save) => { const row = state.records[id]; if (!row || row.deletedAt || !['remote_verified', 'unknown', 'uploading'].includes(row.status))
            throw new OperationError('OFFSITE_PROOF_REQUIRED'); const reference = randomUUID(); row.restoreReferences = [...(row.restoreReferences || []), reference]; await save(); try {
            const result = await downloaded(config, store, id, row, async (encryptedFile) => openArchive({ encryptedFile, privateKeyPem: await readArchiveKey(privateKeyFile), restoreDirectory, expectedSha256: row.sha256, maxBytes: row.maxArchiveBytes??config.maxArchiveBytes }));
            if ((await fileDigest(path.join(result.directory, 'manifest.json'))).sha256 !== row.manifestSha256) {
                await fs.rm(result.directory, { recursive: true, force: true });
                throw new OperationError('ARCHIVE_DIGEST_MISMATCH');
            }
            if (typeof verifyRestored !== 'function')
                return { status: 'archive_verified', backupId: id, directory: result.directory, recoveryVerified: false };
            const verified = await verifyRestored(result.directory);
            if (verified?.status !== 'complete' || verified.failed !== 0)
                throw new OperationError('OFFSITE_RECOVERY_NOT_VERIFIED');
            row.status = 'remote_verified';
            row.recoveryVerifiedAt = clock();
            row.recoveryProof = { manifestSha256: row.manifestSha256, encryptedSha256: row.sha256 };
            await save();
            return { status: 'complete', backupId: id, directory: result.directory, recoveryVerified: true, verification: verified };
        }
        finally {
            row.restoreReferences = (row.restoreReferences || []).filter(value => value !== reference);
            await save();
        } }); },
        // 仅列出当前可清理旧副本，返回绑定保护范围的摘要。
        async retention({ inUse = [], local = false } = {}) { if (!Array.isArray(inUse) || inUse.length > 10000)
            throw new OperationError('INVALID_RETENTION_PROTECTION'); inUse.forEach(objectId); return transaction(config, lock, async (state) => retentionPlan(state, config, clock(), inUse, local)); },
        // 重新核对最新副本后按确认计划清理，默认不动本地原包。
        async prune({ planId, inUse = [], local = false } = {}) { if (!store)
            throw new OperationError('OFFSITE_CONFIGURATION_REQUIRED'); if (!Array.isArray(inUse) || inUse.length > 10000)
            throw new OperationError('INVALID_RETENTION_PROTECTION'); inUse.forEach(objectId); return transaction(config, lock, async (state, save) => { const plan = retentionPlan(state, config, clock(), inUse, local); if (plan.planId !== planId)
            throw new OperationError('RETENTION_PLAN_CHANGED'); if(plan.candidates.length||plan.localCandidates.length){if(!plan.keptRecoverableId)throw new OperationError('NO_RECOVERABLE_BACKUP_TO_KEEP');await downloaded(config,store,plan.keptRecoverableId,state.records[plan.keptRecoverableId],async()=>{});} let removed = 0; for (const id of plan.candidates) {
            const row = state.records[id];
            row.deletePendingAt = clock();
            await save();
            await store.remove(id, row);
            row.deletedAt = clock();
            row.status = 'deleted';
            await save();
            removed++;
        } let localRemoved = 0; if (local)
            await lock(config.sourceBackupDirectory, async () => { for (const id of plan.localCandidates) {
                const row = state.records[id];
                await cleanupLocal(config, id, row);
                row.localDeletedAt = clock();
                await save();
                localRemoved++;
            } }); return { status: 'complete', removed, localRemoved, kept: plan.protected.length }; }); },
        // 管理员查看中断恢复留下的保护编号。
        async references() { return transaction(config, lock, async (state) => ({ references: Object.values(state.records).flatMap(row => (row.restoreReferences || []).map(referenceId => ({ backupId: row.id, referenceId }))) })); },
        // 只有带外证明能够解除明确的旧恢复引用。
        async releaseReference({ backupId, referenceId, proofId }) { objectId(backupId); if (!/^[a-f0-9-]{36}$/.test(referenceId || '') || !/^[-A-Za-z0-9_.:]{1,160}$/.test(proofId || ''))
            throw new OperationError('INVALID_RECOVERY_REFERENCE_PROOF'); return transaction(config, lock, async (state, save) => { const row = state.records[backupId]; if (!row?.restoreReferences?.includes(referenceId))
            throw new OperationError('RECOVERY_REFERENCE_NOT_FOUND'); row.restoreReferences = row.restoreReferences.filter(value => value !== referenceId); row.lastReferenceProof = proofId; await save(); return { status: 'complete', released: true }; }); },
        // 只返回归档数量和配置状态，不输出凭据或业务正文。
        async status() { return transaction(config, lock, async (state) => ({ configured: !!store && !!config.publicKeyFile, archives: Object.values(state.records).filter(row => !row.deletedAt).length, remoteVerified: Object.values(state.records).filter(row => row.status === 'remote_verified').length, recoveryVerified: Object.values(state.records).filter(row => row.recoveryVerifiedAt && !row.deletedAt).length, restoreProtected: Object.values(state.records).filter(row => row.restoreReferences?.length).length, unknown: Object.values(state.records).filter(row => ['unknown', 'uploading'].includes(row.status) || row.deletePendingAt && !row.deletedAt).length })); },
    };
}
// 只有完整异地恢复证明的旧副本可进入清理候选；最新可恢复及显式使用中的副本始终保留。
function retentionPlan(state, config, at, inUse, local = false) { if (local && !config.sourceBackupDirectory || typeof local !== 'boolean')
    throw new OperationError('LOCAL_RETENTION_NOT_CONFIGURED'); if (!Number.isSafeInteger(at) || at < 0)
    throw new OperationError('INVALID_OPERATIONS_CLOCK'); const valid = Object.values(state.records).filter(row => row.status === 'remote_verified' && !row.deletedAt && row.recoveryVerifiedAt && row.recoveryProof?.manifestSha256 === row.manifestSha256 && row.recoveryProof?.encryptedSha256 === row.sha256).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)), latest = valid[0]?.id, cutoff = at - config.retentionDays * 86400000, candidates = valid.filter(row => row.id !== latest && !inUse.includes(row.id) && !row.restoreReferences?.length && row.createdAt < cutoff).map(row => row.id), protectedIds = Object.values(state.records).filter(row => !row.deletedAt && !candidates.includes(row.id)).map(row => row.id).sort(); const localCandidates = local ? Object.values(state.records).filter(row => row.id !== latest && !inUse.includes(row.id) && !row.restoreReferences?.length && !row.localDeletedAt && row.recoveryVerifiedAt && row.recoveryProof?.manifestSha256 === row.manifestSha256 && row.recoveryProof?.encryptedSha256 === row.sha256 && row.createdAt < cutoff).map(row => row.id).sort() : []; if (localCandidates.length && !latest)
    throw new OperationError('NO_RECOVERABLE_BACKUP_TO_KEEP'); const text = JSON.stringify({ local, localCandidates, keptRecoverableId:latest, sourceBackupDirectory: config.sourceBackupDirectory, cutoffDay: Math.floor(cutoff / 86400000), candidates, protected: protectedIds, inUse: [...inUse].sort() }); return { planId: createHash('sha256').update(text).digest('hex'), candidates, localCandidates, keptRecoverableId:latest, protected: protectedIds }; }
// 索引受损时停止运维，不能把错编号或缺证明的副本拿去删除。
function validateState(state) { if (state.version !== 1 || !state.records || Array.isArray(state.records) || Object.keys(state.records).length > 10000)
    throw new OperationError('INVALID_OFFSITE_STATE'); for (const [id, row] of Object.entries(state.records)) {
    objectId(id);
    if (row.id !== id || !Number.isSafeInteger(row.createdAt) || row.createdAt < 0 || !Number.isSafeInteger(row.size) || row.size < 1 || row.size > 2 ** 32 || row.maxArchiveBytes!==undefined&&(!Number.isSafeInteger(row.maxArchiveBytes)||row.maxArchiveBytes<1||row.maxArchiveBytes>2**32-33554432) || !['sha256', 'manifestSha256', 'keyFingerprint'].every(key => /^[a-f0-9]{64}$/.test(row[key] || '')) || !['prepared', 'uploading', 'unknown', 'remote_verified', 'deleted'].includes(row.status) || row.restoreReferences !== undefined && (!Array.isArray(row.restoreReferences) || row.restoreReferences.length > 100 || row.restoreReferences.some(value => !/^[a-f0-9-]{36}$/.test(value))))
        throw new OperationError('INVALID_OFFSITE_STATE');
} }
// 本地清理始终锁住原备份目录，复核完整清单并避开未结束的备份日志。
async function cleanupLocal(config, id, row) { const base = config.sourceBackupDirectory; await strictPrivateDirectory(base); let active; try {
    active = await readState(path.join(base, '.active-backup'));
}
catch (error) {
    if (error.code !== 'ENOENT')
        throw error;
} if (active?.backupId === id || active && active.phase !== 'restored')
    throw new OperationError('BACKUP_IN_USE'); const source = path.join(base, objectId(id)); try {
    await verifyArchive(source);
    if ((await fileDigest(path.join(source, 'manifest.json'))).sha256 !== row.manifestSha256)
        throw new OperationError('ARCHIVE_DIGEST_MISMATCH');
    await fs.rm(source, { recursive: true });
}
catch (error) {
    if (error.code !== 'ENOENT')
        throw error;
} const encrypted = path.join(config.directory, id + '.navi'); try {
    const actual = await fileDigest(encrypted);
    if (actual.sha256 !== row.sha256)
        throw new OperationError('ENCRYPTED_ARCHIVE_DIGEST_MISMATCH');
    await fs.unlink(encrypted);
}
catch (error) {
    if (error.code !== 'ENOENT')
        throw error;
} }
