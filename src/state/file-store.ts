// 会话状态落盘：恢复已校验的追问与确认草稿，供受控 HTTP 入口在回复前保存。
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createShortTermStateStore, type ShortTermStateStore } from "./index.js";
import {CONVERSATION_LIMITS} from './conversation-records.js';
import {expireIdleConfirmations} from './idle-context.js';

const MAX_STATE_BYTES = 1_048_576;

export type PersistentInteractionState = { state: ShortTermStateStore; save(): Promise<void> };

// 首次启动允许无文件；已有文件损坏时拒绝启动，避免把旧上下文静默覆盖。
export async function createFileInteractionState(path: string, options: { now?: () => number; retentionMs?: number; discussionRetentionMs?:number } = {}): Promise<PersistentInteractionState> {
  const filename = resolve(path);
  const now = options.now || Date.now;
  const retentionMs = options.retentionMs ?? CONVERSATION_LIMITS.confirmationIdleMs;
  const discussionRetentionMs=options.discussionRetentionMs??CONVERSATION_LIMITS.discussionRetentionMs;
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 1) throw new Error("会话状态保留时间无效。");
  if(!Number.isSafeInteger(discussionRetentionMs)||discussionRetentionMs<retentionMs)throw new Error('业务讨论保留时间无效。');
  let initial: Record<string, unknown> = {};
  let lastActivityAt = now();
  try {
    const content = await readFile(filename, "utf8");
    if (Buffer.byteLength(content) > MAX_STATE_BYTES) throw new Error("会话状态文件过大。");
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("会话状态格式无效。");
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || typeof record.savedAt !== "number" || !Number.isSafeInteger(record.savedAt) || record.savedAt < 0 || !record.state || typeof record.state !== "object" || Array.isArray(record.state)) throw new Error("会话状态格式无效。");
    // 讨论和执行资格使用不同期限，重启不会把24小时后的讨论全部丢掉。
    if (now() - record.savedAt < discussionRetentionMs) {
      initial = record.state as Record<string, unknown>;
      lastActivityAt = record.savedAt;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("会话状态读取失败，请核对状态文件。");
  }
  const memory = createShortTermStateStore(initial);
  // 长驻进程和重启执行相同的确认过期规则。
  function expireIdleState(): void {
    if (now() - lastActivityAt < retentionMs) return;
    const previous=memory.snapshot();
    const next=now()-lastActivityAt>=discussionRetentionMs?{}:expireIdleConfirmations(previous,now());
    memory.update({...Object.fromEntries(Object.keys(previous).map(key=>[key,undefined])),...next});
    lastActivityAt = now();
  }
  // 所有读写先过期旧快照；新一次会话的更新不会继承过期的编号和草稿。
  function mutate(run: () => void): void {
    expireIdleState();
    run();
    lastActivityAt = now();
  }
  const state: ShortTermStateStore = {
    snapshot() { expireIdleState(); return memory.snapshot(); },
    update(next) { mutate(() => memory.update(next)); },
    clearPendingClarification() { mutate(() => memory.clearPendingClarification()); },
    clearPendingDelete() { mutate(() => memory.clearPendingDelete()); },
    clearPendingConflict() { mutate(() => memory.clearPendingConflict()); },
    clearPendingSchedule() { mutate(() => memory.clearPendingSchedule()); },
    clearPendingImageDraft() { mutate(() => memory.clearPendingImageDraft()); },
  };
  let pending: Promise<void> = Promise.resolve();
  return {
    state,
    save() {
      const content = JSON.stringify({ version: 1, savedAt: now(), state: state.snapshot() });
      lastActivityAt = now();
      const operation = pending.then(async () => {
        if (Buffer.byteLength(content) > MAX_STATE_BYTES) throw new Error("会话状态超出保存上限。");
        await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
        const temporary = `${filename}.${randomUUID()}.tmp`;
        const file = await open(temporary, "wx", 0o600);
        try {
          await file.writeFile(content, "utf8");
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, filename);
        const directory = await open(dirname(filename), "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      });
      pending = operation.catch(() => undefined);
      return operation;
    },
  };
}
