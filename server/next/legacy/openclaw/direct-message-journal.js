// 微信直连操作记录：供 direct-bridge 保存执行及回执状态，单进程串行原子写入。
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname } from "node:path";
// 使用固定错误文字，避免文件路径、回执正文或系统错误带入日志。
export class DirectMessageJournalError extends Error {
    constructor() {
        super("消息记录无法安全读取或保存，已停止处理，请核对记录文件和日程结果。");
    }
}
// 一个桥接实例共用加载缓存及更新队列，落盘成功后才替换内存快照。
export function createDirectMessageJournal(options) {
    let loadTask;
    let records;
    let tail = Promise.resolve();
    let failed = false;
    // 首次 ENOENT 代表空记录；其他读取失败及不合法内容一律停止处理。
    function load() {
        return loadTask ??= (async () => {
            let content;
            try {
                content = await fs.readFile(options.path, "utf8");
            }
            catch (error) {
                if (error.code === "ENOENT")
                    return records = new Map();
                throw error;
            }
            const document = JSON.parse(content);
            if (!document || document.version !== 1 || !document.entries || typeof document.entries !== "object" || Array.isArray(document.entries)) {
                throw new DirectMessageJournalError();
            }
            const entries = Object.entries(document.entries);
            if (entries.length > options.maxEntries)
                throw new DirectMessageJournalError();
            records = new Map(entries.map(([key, value]) => {
                if (!/^[a-f0-9]{64}$/.test(key) || !validRecord(value))
                    throw new DirectMessageJournalError();
                return [key, value];
            }));
            return records;
        })();
    }
    // 所有读改写排队，写入失败后本实例拒绝后续操作，不能拿旧缓存继续执行业务。
    function serial(operation) {
        const task = tail.then(async () => {
            if (failed)
                throw new DirectMessageJournalError();
            try {
                await load();
                return await operation();
            }
            catch {
                failed = true;
                throw new DirectMessageJournalError();
            }
        });
        tail = task.then(() => undefined, () => undefined);
        return task;
    }
    // 同目录临时文件使用独占创建和私有权限，刷新后 rename；不删除任何文件。
    async function save(next) {
        const directory = dirname(options.path);
        await fs.mkdir(directory, { recursive: true });
        const temporaryPath = `${options.path}.${randomUUID()}.tmp`;
        const file = await fs.open(temporaryPath, "wx", 0o600);
        try {
            await file.writeFile(JSON.stringify({ version: 1, entries: Object.fromEntries(next) }), "utf8");
            await file.sync();
        }
        finally {
            await file.close();
        }
        await fs.rename(temporaryPath, options.path);
        const parent = await fs.open(directory, "r");
        try {
            await parent.sync();
        }
        finally {
            await parent.close();
        }
        records = next;
    }
    return {
        // 先保存 processing 再允许新业务；未送达和结果未知的记录不因 TTL 或容量被驱逐。
        prepare(key) {
            return serial(async () => {
                const next = new Map(records);
                const now = options.now();
                for (const [id, record] of next) {
                    if (record.status === "sent" && now - record.sentAt >= options.ttlMs)
                        next.delete(id);
                }
                const existing = next.get(key);
                if (existing)
                    return { record: { ...existing }, isNew: false };
                if (next.size >= options.maxEntries) {
                    let oldest;
                    for (const [id, record] of next) {
                        if (record.status === "sent" && (!oldest || record.sentAt < oldest[1]))
                            oldest = [id, record.sentAt];
                    }
                    if (!oldest)
                        return undefined;
                    next.delete(oldest[0]);
                }
                const record = { createdAt: now, status: "processing" };
                next.set(key, record);
                await save(next);
                return { record: { ...record }, isNew: true };
            });
        },
        // 回复先落盘，发送确认后才标记 sent，删除已送达正文以减少持久化内容。
        update(key, status, reply) {
            return serial(async () => {
                const previous = records.get(key);
                if (!previous || (status === "reply_ready" ? previous.status !== "processing" : previous.status !== "reply_ready")) {
                    throw new DirectMessageJournalError();
                }
                const record = status === "sent"
                    ? { createdAt: previous.createdAt, status, sentAt: options.now() }
                    : { createdAt: previous.createdAt, status, reply: reply };
                if (!validRecord(record))
                    throw new DirectMessageJournalError();
                const next = new Map(records);
                next.set(key, record);
                await save(next);
            });
        },
    };
}
// 严格检查每条记录，损坏内容不能被当作空文件覆盖。
function validRecord(value) {
    if (!value || typeof value !== "object")
        return false;
    const record = value;
    if (!validTime(record.createdAt))
        return false;
    if (record.status === "processing")
        return Object.keys(record).length === 2;
    if (record.status === "sent")
        return validTime(record.sentAt) && Object.keys(record).length === 3;
    return record.status === "reply_ready" && typeof record.reply === "string" && record.reply.length > 0 && record.reply.length <= 32_000 && Object.keys(record).length === 3;
}
// 时间必须可用于保留期比较，拒绝负数或非整数。
function validTime(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
