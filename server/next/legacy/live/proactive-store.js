// 早晚报发送记录：为 proactive-briefing 提供跨进程发送锁和原子文件更新。
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { lock } from "proper-lockfile";
// 发送锁覆盖查重到记录成功，写入锁单独保护不同日期记录的合并。
export function createFileProactiveMessageStore(filePath) {
    return {
        async hasSent(key) {
            return (await readSentKeys(filePath)).has(key);
        },
        async markSent(key) {
            await withFileLock(filePath, "write", async () => {
                const keys = await readSentKeys(filePath);
                keys.add(key);
                await writeSentKeys(filePath, keys);
            });
        },
        withRunLock(run) {
            return withFileLock(filePath, "dispatch", run);
        },
    };
}
// 仅不存在的文件作为首次启动；损坏记录不能当成空记录重新发送。
async function readSentKeys(filePath) {
    try {
        const parsed = JSON.parse(await readFile(filePath, "utf8"));
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.sentKeys)) {
            throw new Error("早晚报发送记录格式无效。");
        }
        const keys = parsed.sentKeys;
        if (keys.some(key => typeof key !== "string" || !key.trim()))
            throw new Error("早晚报发送记录格式无效。");
        return new Set(keys);
    }
    catch (error) {
        if (error.code === "ENOENT")
            return new Set();
        throw new Error("早晚报发送记录读取失败，未重新发送。");
    }
}
// 使用已有带心跳的文件锁，异常退出后可以恢复锁；不持有写锁进行网络发送。
async function withFileLock(filePath, kind, run) {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const release = await lock(`${filePath}.${kind}`, {
        realpath: false,
        retries: { retries: 15, minTimeout: 100, maxTimeout: 1000 },
    });
    try {
        return await run();
    }
    finally {
        await release();
    }
}
// 刷盘后替换同目录文件，读取方只会看到完整的发送记录。
async function writeSentKeys(filePath, keys) {
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
        await file.writeFile(JSON.stringify({ sentKeys: [...keys].sort() }, null, 2), "utf8");
        await file.sync();
    }
    finally {
        await file.close();
    }
    await rename(temporary, filePath);
    const directory = await open(dirname(filePath), "r");
    try {
        await directory.sync();
    }
    finally {
        await directory.close();
    }
}
