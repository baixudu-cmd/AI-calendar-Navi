// 完整私有归档使用逐文件流式封装和AES-GCM加密，随机密钥仅由外部RSA恢复钥匙解开。
import { strictPrivateDirectory } from './private-state.mjs';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, constants } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes, createCipheriv, createDecipheriv, createPublicKey, createPrivateKey, publicEncrypt, privateDecrypt, constants as cryptoConstants } from 'node:crypto';
import { OperationError, absolute } from './contracts.mjs';
import { verifyArchive, inventory, archivePath, fileDigest } from './files.mjs';
const MAGIC = Buffer.from('NAVIBAK1\n'), MAX_HEADER = 4096, DEFAULT_MAX = 2 ** 34;
// 文件和头部采用明确长度，不允许路径穿越、特殊文件或无限数据。
function length(value) { const result = Buffer.alloc(4); result.writeUInt32BE(value); return result; }
// 密钥类型与位数必须可核对，算法固定，不从归档或聊天中接受任意算法名称。
function key(value, privatePart = false) { if (!privatePart && typeof value === 'string' && value.includes('PRIVATE KEY'))
    throw new OperationError('INVALID_ARCHIVE_KEY'); let parsed; try {
    parsed = privatePart ? createPrivateKey(value) : createPublicKey(value);
}
catch {
    throw new OperationError('INVALID_ARCHIVE_KEY');
} if (parsed.asymmetricKeyType !== 'rsa' || parsed.asymmetricKeyDetails?.modulusLength < 2048 || parsed.asymmetricKeyDetails?.modulusLength > 8192)
    throw new OperationError('INVALID_ARCHIVE_KEY'); return parsed; }
// 公钥摘要用于让恢复人员核对钥匙，不保存任何私钥或明文数据密钥。
function fingerprint(value) { return createHash('sha256').update((value.type === 'public' ? value : createPublicKey(value)).export({ format: 'der', type: 'spki' })).digest('hex'); }
// 受信任的清单和实际流读取双重核对，归档在加密过程中变化就中止。
async function* packets(directory, entries, maxBytes) { let total = 0; for (const row of entries) {
    const metadata = Buffer.from(JSON.stringify(row), 'utf8');
    if (metadata.length > MAX_HEADER)
        throw new OperationError('ARCHIVE_SIZE_LIMIT');
    yield length(metadata.length);
    yield metadata;
    const handle = await fs.open(archivePath(directory, row.path), constants.O_RDONLY | constants.O_NOFOLLOW);
    let count = 0;
    const hash = createHash('sha256');
    try {
        const info = await handle.stat();
        if (!info.isFile() || info.size !== row.size)
            throw new OperationError('ARCHIVE_CHANGED');
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
            count += chunk.length;
            total += chunk.length;
            if (count > row.size || total > maxBytes)
                throw new OperationError('ARCHIVE_SIZE_LIMIT');
            hash.update(chunk);
            yield chunk;
        }
        if (count !== row.size || hash.digest('hex') !== row.sha256)
            throw new OperationError('ARCHIVE_CHANGED');
    }
    finally {
        await handle.close();
    }
} yield length(0); }
// 输出文件必须为新私有文件；仅完整加密且源清单未变后返回可信摘要。
export async function sealArchive({ archiveDirectory, outputFile, publicKeyPem, maxBytes = DEFAULT_MAX }) { absolute(outputFile); await strictPrivateDirectory(path.dirname(outputFile)); if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX)
    throw new OperationError('ARCHIVE_SIZE_LIMIT'); await strictPrivateDirectory(archiveDirectory); const manifest = await verifyArchive(archiveDirectory), entries = await inventory(archiveDirectory); if (entries.length > 100001 || entries.reduce((sum, row) => sum + row.size, 0) > maxBytes)
    throw new OperationError('ARCHIVE_SIZE_LIMIT'); const publicKey = key(publicKeyPem), secret = randomBytes(32), iv = randomBytes(12), header = Buffer.from(JSON.stringify({ version: 1, keyFingerprint: fingerprint(publicKey), wrappedKey: publicEncrypt({ key: publicKey, oaepHash: 'sha256', padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING }, secret).toString('base64'), iv: iv.toString('base64') }), 'utf8'); if (header.length > MAX_HEADER)
    throw new OperationError('INVALID_ARCHIVE_KEY'); const prefix = Buffer.concat([MAGIC, length(header.length), header]), cipher = createCipheriv('aes-256-gcm', secret, iv); cipher.setAAD(prefix); let owned = false, writer; try {
    writer = await fs.open(outputFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    owned = true;
    await writer.writeFile(prefix);
    await writer.close();
    writer=undefined;
    await pipeline(Readable.from(packets(archiveDirectory, entries, maxBytes)), cipher, createWriteStream(outputFile, { flags: constants.O_WRONLY | constants.O_NOFOLLOW, start: prefix.length }));
    const tail = await fs.open(outputFile, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
    try {
        await tail.writeFile(cipher.getAuthTag());
        await tail.sync();
    }
    finally {
        await tail.close();
    }
    if (JSON.stringify(await verifyArchive(archiveDirectory)) !== JSON.stringify(manifest))
        throw new OperationError('ARCHIVE_CHANGED');
    return { ...await fileDigest(outputFile), keyFingerprint: fingerprint(publicKey), manifestSha256: (await fileDigest(path.join(archiveDirectory, 'manifest.json'))).sha256 };
}
catch (error) {
    if (owned)
        await fs.unlink(outputFile).catch(() => { });
    if (error instanceof OperationError)
        throw error;
    throw new OperationError('ARCHIVE_ENCRYPTION_FAILED');
}
finally {
    await writer?.close();
    secret.fill(0);
} }
// 精确读取不允许静默截断，所有位置由当前文件长度约束。
async function readAt(handle, size, position) { const value = Buffer.alloc(size); let offset = 0; while (offset < size) {
    const { bytesRead } = await handle.read(value, offset, size - offset, position + offset);
    if (!bytesRead)
        throw new OperationError('ENCRYPTED_ARCHIVE_TRUNCATED');
    offset += bytesRead;
} return value; }
// 明文先在私有临时包完成GCM认证，再解包到全新目录；认证失败不会交付半份恢复。
export async function openArchive({ encryptedFile, privateKeyPem, restoreDirectory, expectedSha256, maxBytes = DEFAULT_MAX }) { absolute(encryptedFile); await strictPrivateDirectory(restoreDirectory, { create: true }); if (!/^[a-f0-9]{64}$/.test(expectedSha256 || '') || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX)
    throw new OperationError('ARCHIVE_PROOF_REQUIRED'); const actual = await fileDigest(encryptedFile); if (actual.sha256 !== expectedSha256 || actual.size > maxBytes + 32 * 1024 * 1024)
    throw new OperationError('ENCRYPTED_ARCHIVE_DIGEST_MISMATCH'); const temporary = await fs.mkdtemp(path.join(restoreDirectory, '.navi-decrypt-')), packet = path.join(temporary, 'packet'); let destination,input; try {
    input = await fs.open(encryptedFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    const magic = await readAt(input, MAGIC.length, 0);
    if (!magic.equals(MAGIC))
        throw new OperationError('INVALID_ENCRYPTED_ARCHIVE');
    const headerSize = (await readAt(input, 4, MAGIC.length)).readUInt32BE();
    if (headerSize < 1 || headerSize > MAX_HEADER)
        throw new OperationError('INVALID_ENCRYPTED_ARCHIVE');
    const bytes = await readAt(input, headerSize, MAGIC.length + 4), header = JSON.parse(bytes.toString('utf8')), offset = MAGIC.length + 4 + headerSize;
    if (header.version !== 1 || Object.keys(header).sort().join(',') !== 'iv,keyFingerprint,version,wrappedKey' || actual.size < offset + 16)
        throw new OperationError('INVALID_ENCRYPTED_ARCHIVE');
    const privateKey = key(privateKeyPem, true);
    if (fingerprint(privateKey) !== header.keyFingerprint)
        throw new OperationError('ARCHIVE_KEY_MISMATCH');
    const secret = privateDecrypt({ key: privateKey, oaepHash: 'sha256', padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(header.wrappedKey, 'base64')), iv = Buffer.from(header.iv, 'base64');
    if (secret.length !== 32 || iv.length !== 12)
        throw new OperationError('INVALID_ENCRYPTED_ARCHIVE');
    const decipher = createDecipheriv('aes-256-gcm', secret, iv);
    decipher.setAAD(Buffer.concat([magic, length(headerSize), bytes]));
    decipher.setAuthTag(await readAt(input, 16, actual.size - 16));
    try {
        await pipeline(createReadStream(encryptedFile, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, start: offset, end: actual.size - 17 }), decipher, createWriteStream(packet, { flags: 'wx', mode: 0o600 }));
    }
    finally {
        secret.fill(0);
    }
    destination = await fs.mkdtemp(path.join(restoreDirectory, 'navi-offsite-recovery-'));
    await unpack(packet, destination, maxBytes);
    const manifest = await verifyArchive(destination);
    return { directory: destination, manifest, keyFingerprint: header.keyFingerprint, encryptedSha256: actual.sha256 };
}
catch (error) {
    if (destination)
        await fs.rm(destination, { recursive: true, force: true });
    if (error instanceof OperationError)
        throw error;
    throw new OperationError('ARCHIVE_DECRYPTION_FAILED');
}
finally {
    await input?.close();
    await fs.rm(temporary, { recursive: true, force: true });
} }
// 仅恢复有界且唯一的普通文件；路径不能借符号链接逃出本次新建目录。
async function unpack(packet, directory, maxBytes) { const handle = await fs.open(packet, constants.O_RDONLY | constants.O_NOFOLLOW), size = (await handle.stat()).size; let offset = 0, total = 0, count = 0; const names = new Set(); try {
    for (;;) {
        const bytes = (await readAt(handle, 4, offset)).readUInt32BE();
        offset += 4;
        if (bytes === 0) {
            if (offset !== size)
                throw new OperationError('INVALID_ARCHIVE_PACKET');
            break;
        }
        if (bytes > MAX_HEADER || offset + bytes > size || ++count > 100001)
            throw new OperationError('ARCHIVE_SIZE_LIMIT');
        const row = JSON.parse((await readAt(handle, bytes, offset)).toString('utf8'));
        offset += bytes;
        if (Object.keys(row).sort().join(',') !== 'path,sha256,size' || !Number.isSafeInteger(row.size) || row.size < 0 || !/^([a-f0-9]{64})$/.test(row.sha256) || offset + row.size > size || names.has(row.path) || total + row.size > maxBytes)
            throw new OperationError('INVALID_ARCHIVE_PACKET');
        const target = archivePath(directory, row.path);
        names.add(row.path);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        let ancestor = path.dirname(target);
        while (ancestor !== directory) {
            const info = await fs.lstat(ancestor);
            if (!info.isDirectory() || info.isSymbolicLink())
                throw new OperationError('INVALID_ARCHIVE_PATH');
            ancestor = path.dirname(ancestor);
        }
        const output = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        const hash = createHash('sha256');
        let copied = 0;
        try {
            while (copied < row.size) {
                const chunk = await readAt(handle, Math.min(65536, row.size - copied), offset + copied);
                hash.update(chunk);
                await output.writeFile(chunk);
                copied += chunk.length;
            }
        }
        finally {
            await output.close();
        }
        if (hash.digest('hex') !== row.sha256)
            throw new OperationError('ARCHIVE_DIGEST_MISMATCH');
        offset += row.size;
        total += row.size;
    }
}
finally {
    await handle.close();
} }
