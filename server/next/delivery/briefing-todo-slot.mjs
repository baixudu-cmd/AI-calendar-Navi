// 早报只从完整日历里建议一段空档，待办和日历都由用户后续决定。
const WORK_WINDOWS = {
  morning: ['09:00', '12:00'], afternoon: ['12:00', '18:00'], evening: ['18:00', '21:00'],
};
const DEFAULT_WINDOW = ['09:00', '18:00'];
const FALLBACK_DURATION = 45;

// 时间已定的待办继续遵循原安排，过期截止日不能算作待生效的空档。
function candidates(items, today, tomorrow) {
  return items.filter(item => item.status !== 'shelved' && !item.startTime && !item.reminderAt &&
      (!item.targetDate || item.targetDate <= tomorrow) && (!item.deadline || item.deadline >= today) &&
      (item.pullbackCount >= 3 || (item.deadline && item.deadline <= tomorrow)))
    .sort((a, b) => (a.deadline || '9999').localeCompare(b.deadline || '9999') ||
      (a.priority ?? 2) - (b.priority ?? 2) || (b.pullbackCount ?? 0) - (a.pullbackCount ?? 0));
}

// 将单次建议的开始时间对齐到下一个五分钟，结束时间按实际时长计算。
function minute(clock) { const [hour, min] = clock.split(':').map(Number); return hour * 60 + min; }
function clock(min) { return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }

// 同样的时段只检查一次，选择能容下该事项的连续空档。
function fit(calendarFreeWindows, listed, items, date, notBefore) {
  const cache = new Map();
  for (const item of items) {
    if (item.targetDate && item.targetDate > date || item.deadline && item.deadline < date) continue;
    const settings = WORK_WINDOWS[item.preferredWindow] || DEFAULT_WINDOW;
    if (!cache.has(settings)) {
      const [startTime, endTime] = settings;
      cache.set(settings, calendarFreeWindows(listed.data, { date, startTime, endTime, notBefore, travelBufferMinutes: 15 }) || []);
    }
    const duration = item.durationMinutes ?? FALLBACK_DURATION;
    for (const window of cache.get(settings)) {
      const start = Math.ceil(minute(window.startTime) / 5) * 5;
      if (minute(window.endTime) - start < Math.max(FALLBACK_DURATION, duration)) continue;
      const title = [...item.title.replace(/\s+/gu, ' ').trim()].slice(0, 60).join('');
      return `${clock(start)}–${clock(start + duration)} 可以用来处理「${title}」。`;
    }
  }
}

// 今天找不到位置时才读取明天，读取不完整时仍然可以正常发早报。
export async function morningTodoSlot({ modules, items, adapter, listed, today, tomorrow, notBefore, timezone }) {
  const calendarFreeWindows = modules.freeWindows?.calendarFreeWindows;
  if (!calendarFreeWindows || adapter.target?.timezone && adapter.target.timezone !== timezone) return undefined;
  const tasks = candidates(items, today, tomorrow);
  if (!tasks.length) return undefined;
  const current = fit(calendarFreeWindows, listed, tasks, today, notBefore);
  if (current) return `今天 ${current}`;
  if (!tasks.some(item => !item.deadline || item.deadline >= tomorrow)) return undefined;
  try {
    const next = await adapter.listEvents({ date: tomorrow });
    if (!modules.completeness.hasCompleteCalendarList(next)) return undefined;
    const suggestion = fit(calendarFreeWindows, next, tasks, tomorrow);
    return suggestion ? `明天 ${suggestion}` : undefined;
  } catch { return undefined; }
}
