// 独立HTTPS对象端只收密文；可信摘要来自本机日志，远端自报摘要不能替代下载核对。
import fs from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { OperationError, fields, readPrivateJson } from './contracts.mjs';
import { receiverAddress } from './admin-receiver.mjs';
import { fileDigest } from './files.mjs';
// 对象编号固定为Navi备份编号，不能经URL路径访问其他资源。
export function objectId(value) { if (!/^navi-backup-\d+-[a-f0-9-]{36}$/.test(value || ''))
    throw new OperationError('INVALID_BACKUP_ID'); return value; }
// 请求固定对象路径且禁止重定向；上传采用不可覆盖语义，恢复下载有严格字节上限。
export async function createOffsiteStore(filename, { fetch: request = fetch, development = false } = {}) {
    const config = await readPrivateJson(filename);
    fields(config, ['url', 'token', 'timeoutMs']);
    const base = receiverAddress(config.url, { development }), timeoutMs = config.timeoutMs ?? 120000;
    if (typeof config.token !== 'string' || !/^[\x21-\x7e]{20,4096}$/.test(config.token) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600000)
        throw new OperationError('INVALID_OFFSITE_STORE');
    // 接收方不能通过对象名、重定向或错误正文扩展本次权限。
    const address = id => base.replace(/\/$/, '') + '/' + encodeURIComponent(objectId(id)) + '.navi';
    const headers = () => ({ authorization: 'Bearer ' + config.token });
    return {
        async put(id, filename, expected) { try {
            const actual = await fileDigest(filename);
            if (actual.sha256 !== expected.sha256 || actual.size !== expected.size)
                throw new OperationError('ENCRYPTED_ARCHIVE_DIGEST_MISMATCH');
            const response = await request(address(id), { method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), duplex: 'half', headers: { ...headers(), 'if-none-match': '*', 'content-type': 'application/octet-stream', 'content-length': String(actual.size), 'x-navi-sha256': actual.sha256 }, body: createReadStream(filename, { flags: constants.O_RDONLY | constants.O_NOFOLLOW }) });
            await response.body?.cancel().catch(() => { });
            if (!response.ok && response.status !== 412)
                throw new OperationError('OFFSITE_UPLOAD_UNCERTAIN');
            return { attempted: true };
        }
        catch (error) {
            if (error instanceof OperationError)
                throw error;
            throw new OperationError('OFFSITE_UPLOAD_UNCERTAIN');
        } },
        async get(id, filename, expected) { if (!/^[a-f0-9]{64}$/.test(expected.sha256 || '') || !Number.isSafeInteger(expected.size) || expected.size < 1 || expected.size > 2 ** 32)
            throw new OperationError('OFFSITE_PROOF_REQUIRED'); let handle, owned = false; try {
            const response = await request(address(id), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: headers() });
            if (response.status === 404) {
                await response.body?.cancel().catch(() => { });
                return { notFound: true };
            }
            if (!response.ok || response.headers.get('content-length') && Number(response.headers.get('content-length')) !== expected.size)
                throw new OperationError('OFFSITE_DOWNLOAD_FAILED');
            handle = await fs.open(filename, 'wx', 0o600);
            owned = true;
            const reader = response.body?.getReader();
            if (!reader)
                throw new OperationError('OFFSITE_DOWNLOAD_FAILED');
            let bytes = 0;
            const hash = createHash('sha256');
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    bytes += value.length;
                    if (bytes > expected.size)
                        throw new OperationError('OFFSITE_DOWNLOAD_SIZE_MISMATCH');
                    hash.update(value);
                    await handle.writeFile(value);
                }
            }
            finally {
                await reader.cancel().catch(() => { });
            }
            if (bytes !== expected.size || hash.digest('hex') !== expected.sha256)
                throw new OperationError('ENCRYPTED_ARCHIVE_DIGEST_MISMATCH');
            await handle.sync();
            return { verified: true };
        }
        catch (error) {
            if (owned)
                await fs.unlink(filename).catch(() => { });
            if (error instanceof OperationError)
                throw error;
            throw new OperationError('OFFSITE_DOWNLOAD_FAILED');
        }
        finally {
            await handle?.close();
        } },
        async remove(id, expected) { try {
            const response = await request(address(id), { method: 'DELETE', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { ...headers(), 'if-match': '"' + expected.sha256 + '"', 'x-navi-sha256': expected.sha256 } });
            await response.body?.cancel().catch(() => { });
            if (!response.ok && response.status !== 404)
                throw new OperationError('OFFSITE_DELETE_UNCERTAIN');
            return { removed: true };
        }
        catch (error) {
            if (error instanceof OperationError)
                throw error;
            throw new OperationError('OFFSITE_DELETE_UNCERTAIN');
        } },
    };
}
