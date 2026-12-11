// 运维状态采用私有有界JSON读取，写入复用fsync日志；不让大出站箱突破配置文件的小上限。
import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { OperationError, absolute } from './contracts.mjs';
// ENOENT只表示尚未建立状态；其他故障统一分类，不能降级为一份空状态。
export async function readState(filename, { maxBytes = 16777216 } = {}) { absolute(filename); let handle; try {
    handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.mode & 0o077 || info.size > maxBytes)
        throw new OperationError('OPERATIONS_STATE_INVALID');
    const text = await handle.readFile();
    if (text.length > maxBytes)
        throw new OperationError('OPERATIONS_STATE_INVALID');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(text));
}
catch (error) {
    if (error.code === 'ENOENT')
        throw error;
    if (error instanceof OperationError)
        throw error;
    throw new OperationError('OPERATIONS_STATE_UNAVAILABLE');
}
finally {
    await handle?.close();
} }
// 接收方正文有上限，超限即取消读取，不把任意服务器正文留在内存或日志里。
export async function boundedJson(response, maxBytes = 4096) { const reader = response.body?.getReader(); if (!reader)
    throw new OperationError('RECEIVER_REPLY_INVALID'); const buffers = []; let size = 0; try {
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        size += value.length;
        if (size > maxBytes)
            throw new OperationError('RECEIVER_REPLY_INVALID');
        buffers.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)));
}
finally {
    await reader.cancel().catch(() => { });
} }
// 新扩展的所有目录逐级拒绝符号链接；最终目录必须只有本人可读写。
export async function strictPrivateDirectory(directory, { create = false } = {}) { absolute(directory); let current = path.parse(directory).root; for (const part of directory.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    let info;
    try {
        info = await fs.lstat(current);
    }
    catch (error) {
        if (error.code !== 'ENOENT' || !create)
            throw error;
        try {
            await fs.mkdir(current, { mode: 0o700 });
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
        info = await fs.lstat(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory() || current === directory && (info.mode & 0o077))
        throw new OperationError('PRIVATE_DIRECTORY_INVALID');
} return directory; }
