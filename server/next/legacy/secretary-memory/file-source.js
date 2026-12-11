// 只读日历历史缓存：立即提供已有快照，在后台更新；不调用任何写日历方法。
import { readFile, stat, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { calendarDayInterval, calendarEventInterval } from '../calendar/time-interval.js';
import { SECRETARY_HISTORY_POLICY as POLICY } from '../config/secretary.js';
import { buildSecretaryProfile } from './index.js';
// 缓存仅保留日程业务字段，不保留附件链接、令牌、配置或任意对象扩展。
export function normalizeHistorySnapshot(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return;
    const v = value;
    if (v.version !== 1 || typeof v.readAt !== 'string' || !Number.isFinite(Date.parse(v.readAt)) || typeof v.timezone !== 'string' || !Array.isArray(v.events) || v.events.length > POLICY.maxEvents || !Array.isArray(v.coverage) || v.coverage.length > 24)
        return;
    try {
        new Intl.DateTimeFormat('en', { timeZone: v.timezone }).format();
    }
    catch {
        return;
    }
    const coverage = [];
    for (const c of v.coverage) {
        if (!c || typeof c !== 'object' || !calendarDayInterval(c.startDate) || !calendarDayInterval(c.endDate) || c.endDate < c.startDate || typeof c.ok !== 'boolean' || !Number.isSafeInteger(c.count) || c.count < 0)
            return;
        coverage.push({ startDate: c.startDate, endDate: c.endDate, ok: c.ok, count: c.count });
    }
    const events = [];
    for (const e of v.events) {
        if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id || e.id.length > 500 || typeof e.title !== 'string' || !e.title.trim() || e.title.length > 1000 || !calendarEventInterval(e))
            return;
        const clean = (s) => s.replace(/https?:\/\/\S+|\bsk-[A-Za-z0-9_-]{12,}|Bearer\s+\S+/gi, '[已省略]');
        events.push({ id: e.id, title: clean(e.title), start: e.start, ...(e.end ? { end: e.end } : {}), ...(typeof e.location === 'string' ? { location: clean(e.location).slice(0, 1000) } : {}), ...(typeof e.busy === 'boolean' ? { busy: e.busy } : {}) });
    }
    return { version: 1, readAt: v.readAt, timezone: v.timezone, coverage, events };
}
// 快照完整性只表示历史读取范围，不代表当前日历仍然相同。
function profileOf(snapshot) { return buildSecretaryProfile({ events: snapshot.events, now: snapshot.readAt, timezone: snapshot.timezone, coverage: { complete: snapshot.coverage.length > 0 && snapshot.coverage.every(c => c.ok), startDate: snapshot.coverage[0]?.startDate, endDate: snapshot.coverage.at(-1)?.endDate, readAt: snapshot.readAt, sources: snapshot.coverage.map(c => ({ name: c.startDate + '至' + c.endDate, ok: c.ok, complete: c.ok })), sourceErrorCount: snapshot.coverage.filter(c => !c.ok).length } }); }
// 本地日期只由服务端时区计算，用户消息不能扩大历史读取范围。
function localDay(now, timezone) { const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now)); return ['year', 'month', 'day'].map(t => parts.find(p => p.type === t).value).join('-'); }
// 把日历刻度转回日期，避免执行机器时区改变边界。
function dayAt(minute) { return new Date(minute * 60000).toISOString().slice(0, 10); }
// 每个实例只保留一个更新任务；失败保留旧快照，不把失败当作空历史。
export function createFileSecretaryProfileSource(input) {
    let cached, profile, mtime = -1, pending, lastAttempt = Number.NEGATIVE_INFINITY;
    const now = () => input.now?.() || new Date().toISOString(), refreshMs = input.refreshMs ?? POLICY.refreshMs, historyDays = input.historyDays ?? POLICY.historyDays;
    if (!Number.isSafeInteger(historyDays) || historyDays < 1 || historyDays > 365 || !Number.isFinite(refreshMs) || refreshMs <= 0)
        throw Error('历史读取预算无效。');
    // 文件变化时重新校验，读取失败不泄露路径或原文。
    const read = async () => { try {
        const info = await stat(input.path);
        if (info.size > POLICY.maxBytes)
            throw Error('large cache');
        if (info.mtimeMs !== mtime) {
            const parsed = normalizeHistorySnapshot(JSON.parse(await readFile(input.path, 'utf8')));
            if (!parsed)
                throw Error('invalid cache');
            cached = parsed;
            profile = profileOf(parsed);
            mtime = info.mtimeMs;
        }
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            console.warn('历史上下文缓存暂时不可用，保留已有参考。');
    } };
    // 每段最多31天，只有全部读取成功才替换旧快照。
    const refresh = async () => { if (pending)
        return pending; if (!input.calendar)
        return; pending = (async () => { lastAttempt = Date.parse(now()); const today = localDay(now(), input.timezone), end = calendarDayInterval(today).startMinute, start = end - (historyDays - 1) * 1440, coverage = [], events = new Map(); for (let cursor = start; cursor <= end; cursor += 31 * 1440) {
        const startDate = dayAt(cursor), endDate = dayAt(Math.min(end, cursor + 30 * 1440));
        const listed = await input.calendar.listEvents({ range: { startDate, endDate } });
        coverage.push({ startDate, endDate, ok: listed.ok, count: listed.ok ? listed.data.length : 0 });
        if (!listed.ok)
            throw Error('incomplete history');
        for (const e of listed.data)
            events.set(e.id, e);
        if (events.size > POLICY.maxEvents)
            throw Error('too many history events');
    } const snapshot = normalizeHistorySnapshot({ version: 1, readAt: now(), timezone: input.timezone, coverage, events: [...events.values()] }); if (!snapshot)
        throw Error('invalid history'); const text = JSON.stringify(snapshot); if (Buffer.byteLength(text) > POLICY.maxBytes)
        throw Error('large history'); await mkdir(dirname(input.path), { recursive: true }); const temp = input.path + '.tmp-' + randomUUID(); await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 }); await rename(temp, input.path); cached = snapshot; profile = profileOf(snapshot); mtime = (await stat(input.path)).mtimeMs; })().catch(() => { console.warn('历史日历未能完整更新，继续使用上次读取结果。'); }).finally(() => { pending = undefined; }); return pending; };
    return { async load() { await read(); const timestamp = Date.parse(now()); if (input.calendar && (!cached || timestamp - Date.parse(cached.readAt) >= refreshMs) && timestamp - lastAttempt >= POLICY.retryMs)
            void refresh(); return profile; }, refresh };
}
