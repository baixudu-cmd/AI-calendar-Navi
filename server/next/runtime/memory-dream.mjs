// 夜间整理只读取本人待办和隔日观察，保存候选与每日回执，无需模型或日历写入。
import { zonedParts } from '../../calendar-connectors/time.mjs';
import { assertPersonalOpenInTransaction } from '../product/personal-contracts.mjs';
import { recordNightlyHabitCandidate } from '../core/memory-offers.mjs';

const USER = 'core_user', EXPERIENCE = 'experience', NIGHTLY = 'memory-dream-nightly';
const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MEMORY_DREAM_HOUR = 3;

// 将同一个绝对时刻换算到用户日历当地的天和钟点，兼容夏令时。
function localDay(at, timezone) {
  const { year, month, day, hour } = zonedParts(at, timezone);
  const date = [String(year).padStart(4, '0'), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
  return { date, hour };
}

// 同一天只保留一份整理回执。写入失败时回执和整理结果一起回滚。
export function createNightlyMemoryDream({ repository, modules, calendarDirectory, isActive, clock = Date.now, localHour = DEFAULT_MEMORY_DREAM_HOUR }) {
  if (!Number.isInteger(localHour) || localHour < 0 || localHour > 23) throw TypeError('夜间整理钟点无效');
  const dream = modules.dream, seeds = modules.seed;

  async function tick(scope) {
    const timezone = (await calendarDirectory.getDefaultTarget(scope))?.timezone || 'Asia/Shanghai';
    const at = clock(), { date, hour } = localDay(at, timezone);
    if (hour < localHour) return { status: 'not_due' };
    const completed = await repository.read(scope, USER, NIGHTLY);
    if (completed?.data.date >= date) return { status: 'already_done' };
    if (!await isActive(scope)) return { status: 'inactive' };

    return repository.transaction(scope, async tx => {
      await assertPersonalOpenInTransaction(tx);
      if ((await tx.get('product_account', 'self'))?.data.status === 'paused') return { status: 'inactive' };
      const marker = await tx.get(USER, NIGHTLY);
      if (marker?.data.date >= date) return { status: 'already_done' };
      const experience = await tx.get(USER, EXPERIENCE);
      if (experience && !['dreamRuns', 'entries', 'observations'].every(key => Array.isArray(experience.data[key]))) {
        throw Error('记忆快照无法核对，未覆盖旧记录');
      }
      const previous = (experience?.data.dreamRuns || []).reduce((latest, run) => {
        const time = Date.parse(run.ranAt);
        return Number.isFinite(time) && time <= at && (!latest || time > latest.at)
          ? { at: time, observationCount: run.observationCount } : latest;
      }, undefined);
      const remember = (completedAt, observationCount) => tx.put(USER, NIGHTLY, { date, timezone, completedAt, observationCount }, { expectedRevision: marker?.revision ?? 0 });
      if (previous && localDay(previous.at, timezone).date === date) {
        // 独立整理任务已成功运行过时，延用旧快照，避免重复计入同一批观察。
        await recordNightlyHabitCandidate(tx, experience.data.observations, at, timezone);
        await remember(previous.at, Number.isSafeInteger(previous.observationCount) ? previous.observationCount : 0);
        return { status: 'already_done' };
      }
      const todo = await tx.get(USER, 'todos');
      if (todo && !Array.isArray(todo.data)) throw Error('待办快照无法核对，未覆盖旧记录');
      if (!experience && !todo?.data.length) {
        await recordNightlyHabitCandidate(tx, [], at, timezone);
        await remember(at, 0);
        return { status: 'empty' };
      }
      const store = dream.createMemoryMemoryDreamStore(experience?.data);
      const seedStore = seeds.createMemorySeedLiteStore(todo?.data || []);
      // 上次截止的毫秒已读过。相邻日期按真实间隔续接，停机多日最多回看 48 小时。
      const since = new Date(previous ? Math.max(previous.at + 1, at - 2 * DAY_MS) : at - DAY_MS).toISOString();
      const result = await dream.consolidateMemoryDream({ store, seedStore, now: new Date(at).toISOString(), since });
      const snapshot = await store.load();
      await tx.put(USER, EXPERIENCE, snapshot, { expectedRevision: experience?.revision ?? 0 });
      await recordNightlyHabitCandidate(tx, snapshot.observations, at, timezone);
      await remember(at, result.observationCount);
      return { status: 'complete', observationCount: result.observationCount };
    });
  }

  return { tick };
}
