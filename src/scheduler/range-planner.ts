// 多日纯规划器：依据已读取占用生成可审阅方案；调用方负责确认、重新核对与实际写入。
import {normalizeExcludedWindows,type ExcludedWindow} from './excluded-windows.js';
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import { calendarDayInterval, calendarEventInterval } from '../calendar/time-interval.js';

export const RANGE_PLAN_DEFAULTS = Object.freeze({ workStart: '09:00', workEnd: '18:00', bufferMinutes: 15, stepMinutes: 15, minBlockMinutes: 30, weekdays: [1, 2, 3, 4, 5] as readonly number[] });
export type RangePlanTask = { beforeEvent?:import('../contract/before-event.js').BeforeEventDependency; id: string; title: string; durationMinutes: number; durationEstimated?: boolean; excludedWindows?: ExcludedWindow[]; excludedWindowsEstimated?: boolean; priority?: 1 | 2 | 3; deadline?: string; preferredDate?: string; preferredStartTime?: string; preferredEndTime?:string; startTime?:string; preferredWindow?: 'morning' | 'afternoon' | 'evening'; splitAllowed?: boolean; minBlockMinutes?: number; sourceIds?: string[]; location?: string; notes?: string; reminderAtStart?: boolean; reminderMinutes?: number | number[] };
export type RangePlanInput = { startDate: string; endDate: string; tasks: RangePlanTask[]; events: FeishuCalendarEvent[]; workStart?: string; workEnd?: string; bufferMinutes?: number; weekdays?: number[]; stepMinutes?: number; notBefore?: {date:string;startTime:string} };
export type RangePlanItem = { taskId: string; title: string; date: string; startTime: string; endTime: string; endDate?: string; durationMinutes: number; partNumber: number; partCount: number; sourceIds?: string[]; location?: string; notes?: string; reminderAtStart?: boolean; reminderMinutes?: number | number[] };
export type RangePlanResult = { ok: boolean; items: RangePlanItem[]; unscheduled: Array<{ taskId: string; title: string; reason: string }>; assumptions: string[] };
type Block = { start: number; end: number };
type Window = Block & { date: string; midnight: number };
type Settings = { workStart: number; workEnd: number; buffer: number; step: number; weekdays: number[]; dates: string[]; notBefore?:number };
const DAY = 1440;

// 只接受完整本地日期，避免无效日期被Date自动滚到下个月。
function dateMinute(value: unknown): number | null { if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null; return calendarDayInterval(value)?.startMinute ?? null; }
// 工作结束可用24:00；输出时会转换成次日00:00。
function clock(value: unknown, allowMidnight = false): number | null { if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return null; const [hour, minute] = value.split(':').map(Number); return hour < 24 && minute < 60 ? hour * 60 + minute : allowMidnight && hour === 24 && minute === 0 ? DAY : null; }
// 有界配置失败时整体拒绝，不能把错误配置当作默认窗口。
function settings(input: RangePlanInput): Settings {
  const start = dateMinute(input.startDate), end = dateMinute(input.endDate);
  if (start === null || end === null || end < start || end - start >= 7 * DAY) throw new Error('规划需要合法的开始和结束日期，一次最多7天。');
  const workStart = clock(input.workStart ?? RANGE_PLAN_DEFAULTS.workStart), workEnd = clock(input.workEnd ?? RANGE_PLAN_DEFAULTS.workEnd, true);
  if (workStart === null || workEnd === null || workStart >= workEnd) throw new Error('工作时间窗口无效，请明确当天的开始和结束时刻。');
  const buffer = input.bufferMinutes ?? RANGE_PLAN_DEFAULTS.bufferMinutes, step = input.stepMinutes ?? RANGE_PLAN_DEFAULTS.stepMinutes;
  if (!Number.isInteger(buffer) || buffer < 0 || buffer > DAY || !Number.isInteger(step) || step < 1 || step > 60) throw new Error('缓冲或时间步长配置无效。');
  const weekdays = input.weekdays ?? [...RANGE_PLAN_DEFAULTS.weekdays];
  if (!Array.isArray(weekdays) || !weekdays.length || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error('工作日配置无效，请用0至6表示周日至周六。');
  const dates = []; for (let day = start; day <= end; day += DAY) dates.push(new Date(day * 60000).toISOString().slice(0, 10));
  let notBefore:number|undefined;
  if(input.notBefore){const day=dateMinute(input.notBefore.date),time=clock(input.notBefore.startTime);if(day===null||time===null)throw new Error('当前日期或时刻无效，暂时不能规划。');notBefore=day+time;}
  return { workStart, workEnd, buffer, step, weekdays: [...new Set(weekdays)], dates,notBefore };
}

// 必须有完整的忙碌时间；空闲标记明确为false时不参与占用，也不猜其结束时间。
function busyBlocks(events: FeishuCalendarEvent[], buffer: number): Block[] {
  if (!Array.isArray(events)) throw new Error('日历来源尚未完整读取，暂时不能判断空闲。');
  const blocks: Block[] = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') throw new Error('日历来源包含无法核对的占用，暂时不能规划。');
    if (event.busy === false) continue;
    if (typeof event.end !== 'string' || !event.end) throw new Error('忙碌日程缺少结束时间，请先核对来源。');
    const interval = calendarEventInterval(event);
    if (!interval) throw new Error('忙碌日程的日期或起止时间无效，请先核对来源。');
    blocks.push({ start: interval.startMinute - buffer, end: interval.endMinute + buffer });
  }
  return blocks;
}

// 任务内容独立验证，单个任务缺少信息时不会拖掉其他合法任务。
function taskProblem(task: RangePlanTask): string | null {
  if (!task || typeof task !== 'object' || typeof task.id !== 'string' || !task.id.trim() || task.id.length > 200 || typeof task.title !== 'string' || !task.title.trim() || task.title.length > 1000) return '任务缺少有效编号或标题。';
  if (!Number.isInteger(task.durationMinutes) || task.durationMinutes < 1 || task.durationMinutes > 7 * DAY) return '任务时长无效，请提供1至10080分钟的完整时长。';
  if (task.priority !== undefined && ![1, 2, 3].includes(task.priority)) return '任务优先级无效。';
  if (task.deadline !== undefined && dateMinute(task.deadline) === null || task.preferredDate !== undefined && dateMinute(task.preferredDate) === null) return '任务的截止日或指定日期无效。';
  if (task.preferredWindow !== undefined && !['morning', 'afternoon', 'evening'].includes(task.preferredWindow)) return '任务指定时段无效。';
  if (task.excludedWindows !== undefined && !normalizeExcludedWindows(task.excludedWindows) || task.excludedWindowsEstimated !== undefined && typeof task.excludedWindowsEstimated !== 'boolean') return '任务禁排时段无效，请提供最多8段当天有效的起止时刻。';
  if(task.startTime!==undefined&&clock(task.startTime)===null)return '任务固定开始时间无效。';
  if(task.preferredEndTime!==undefined&&clock(task.preferredEndTime)===null)return '任务最晚结束时间无效。';
  if(task.preferredStartTime&&task.preferredEndTime&&task.preferredStartTime>=task.preferredEndTime)return '任务可安排时段无效。';
  if (task.preferredStartTime !== undefined && clock(task.preferredStartTime) === null) return '任务指定开始时间无效。';
  if (task.splitAllowed !== undefined && typeof task.splitAllowed !== 'boolean' || task.minBlockMinutes !== undefined && (!Number.isInteger(task.minBlockMinutes) || task.minBlockMinutes < 1 || task.minBlockMinutes > task.durationMinutes)) return '拆分许可或最小分段时长无效。';
  if (task.sourceIds !== undefined && (!Array.isArray(task.sourceIds) || task.sourceIds.length > 50 || task.sourceIds.some(id => typeof id !== 'string' || !id || id.length > 200))) return '任务来源编号无效。';
  for (const key of ['location', 'notes'] as const) if (task[key] !== undefined && (typeof task[key] !== 'string' || task[key]!.length > (key === 'location' ? 2000 : 16000))) return '任务地点或备注无效。';
  const reminders = task.reminderMinutes;
  if (reminders !== undefined) { const list = Array.isArray(reminders) ? reminders : [reminders]; if (!list.length || list.length > 3 || list.some(value => !Number.isInteger(value) || value < 0 || value > 40320)) return '任务提醒时间无效。'; }
  return null;
}

// 日期和时段都按硬限制处理；未指定时只使用调用方允许的工作窗口。
function taskWindows(task: RangePlanTask, config: Settings): Window[] {
  const preferred = task.preferredWindow === 'morning' ? [0, 12 * 60] : task.preferredWindow === 'afternoon' ? [12 * 60, 18 * 60] : task.preferredWindow === 'evening' ? [18 * 60, DAY] : [0, DAY];
  const start = task.startTime?clock(task.startTime)!:Math.max(config.workStart, preferred[0]!, task.preferredStartTime ? clock(task.preferredStartTime)! : 0), end = Math.min(config.workEnd, preferred[1]!,task.preferredEndTime?clock(task.preferredEndTime)!:DAY,task.startTime?start+task.durationMinutes:DAY);
  if(start<config.workStart||start<preferred[0]!||task.preferredStartTime&&start<clock(task.preferredStartTime)!)return [];
  if (start >= end) return [];
  return config.dates.filter(date => (!task.deadline || date <= task.deadline) && (!task.preferredDate || date === task.preferredDate) && config.weekdays.includes(new Date(date + 'T00:00:00Z').getUTCDay())).map(date => { const midnight = dateMinute(date)!; return { date, midnight, start: Math.max(midnight + start,config.notBefore??-Infinity), end: midnight + end }; });
}

// 用所有原占用和已规划任务扣除窗口，重叠、全天和跨日占用使用同一套边界。
function freeWindows(windows: Window[], occupied: Block[], step: number): Window[] {
  const blocks = [...occupied].sort((a, b) => a.start - b.start || a.end - b.end), result: Window[] = [];
  for (const window of windows) {
    let cursor = window.start;
    // 候选开始按当天零点对齐步长，分钟余数不受运行机器时区影响。
    const add = (end: number) => { const start = window.midnight + Math.ceil((cursor - window.midnight) / step) * step; if (start < end) result.push({ ...window, start, end }); };
    for (const block of blocks) { if (block.end <= cursor) continue; if (block.start >= window.end) break; if (block.start > cursor) add(Math.min(block.start, window.end)); cursor = Math.max(cursor, block.end); if (cursor >= window.end) break; }
    if (cursor < window.end) add(window.end);
  }
  return result;
}

// 一项任务先完整试排，未排完就返回空，不能把半个任务或临时占位带到下一项。
function allocate(task: RangePlanTask, free: Window[]): Window[] | null {
  if (!task.splitAllowed) { const slot = free.find(window => window.end - window.start >= task.durationMinutes); return slot ? [{ ...slot, end: slot.start + task.durationMinutes }] : null; }
  const minimum = task.minBlockMinutes ?? Math.min(RANGE_PLAN_DEFAULTS.minBlockMinutes, task.durationMinutes), parts: Window[] = [];
  let remaining = task.durationMinutes;
  for (const slot of free) {
    // 拆分只放宽连续时长；首段仍须从用户指定时刻开始，不能绕过占用或当前时刻晚开。
    if (!parts.length && task.startTime && slot.start !== slot.midnight + clock(task.startTime)!) continue;
    let length = Math.min(Math.floor(slot.end - slot.start), remaining);
    if (remaining > length && remaining - length < minimum) length -= minimum - (remaining - length);
    if (length < minimum) continue;
    parts.push({ ...slot, end: slot.start + length }); remaining -= length;
    if (!remaining) return parts;
  }
  return null;
}

// 时段受限的连续任务优先用稀缺空档，普通任务和可拆任务沿用原顺序。
function countCandidateStarts(task: RangePlanTask, windows: Window[], occupied: Block[]): number {
    if (task.splitAllowed || !(task.startTime || task.preferredDate || task.deadline ||
        task.preferredStartTime || task.preferredEndTime || task.preferredWindow || task.excludedWindows?.length))
        return Infinity;
    const count = freeWindows(windows, occupied, 1).reduce((total, window) => total + Math.max(0, Math.floor(window.end - window.start) - task.durationMinutes + 1), 0);
    return count || Infinity;
}
// 输出只复制业务元数据；每个分段都有编号和原任务标识，供确认端按整项核对。
function itemOf(task: RangePlanTask, part: Window, index: number, count: number): RangePlanItem {
  const time = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  const end = part.end - part.midnight;
  return { taskId: task.id, title: task.title, date: part.date, startTime: time(part.start - part.midnight), endTime: time(end === DAY ? 0 : end), ...(end === DAY ? { endDate: new Date(part.end * 60000).toISOString().slice(0, 10) } : {}), durationMinutes: part.end - part.start, partNumber: index + 1, partCount: count, ...(task.sourceIds ? { sourceIds: [...task.sourceIds] } : {}), ...(task.location !== undefined ? { location: task.location } : {}), ...(task.notes !== undefined ? { notes: task.notes } : {}), ...(task.reminderAtStart === true ? { reminderAtStart:true } : {}), ...(task.reminderMinutes !== undefined ? { reminderMinutes: Array.isArray(task.reminderMinutes) ? [...task.reminderMinutes] : task.reminderMinutes } : {}) };
}

// 不满足限制时说明具体原因，不擅自改天、改时段、延后截止日或允许拆分。
function unavailableReason(task: RangePlanTask, windows: Window[]): string {
  if (task.preferredDate && task.deadline && task.preferredDate > task.deadline) return '指定日期晚于截止日，无法同时满足。';
  if (!windows.length) return task.deadline ? '截止日前没有符合指定日期、时段和工作日的可用工作窗口。' : '指定日期、时段或工作日内没有可用工作窗口。';
  if(task.excludedWindows?.length)return '避开指定禁排时段后，符合日期、截止日和指定时段的空档不足，无法排完任务。';
  return task.splitAllowed ? '符合日期、截止日和指定时段的空档不足，无法按最小分段时长排完全部任务。' : '没有符合日期、截止日和指定时段的连续空档；本任务未允许拆分。';
}

// 调用方必须传入已读取的日历结果；本函数只计算方案，不访问外部服务或状态。
export function planRange(input: RangePlanInput): RangePlanResult {
  const tasks = Array.isArray(input?.tasks) ? input.tasks : [], items: RangePlanItem[] = [], unscheduled: RangePlanResult['unscheduled'] = [];
  let config: Settings, occupied: Block[];
  try {
    if (!Array.isArray(input?.tasks) || !tasks.length || tasks.length > 20) throw new Error('一次规划需要1至20个任务，不能静默截断超出的任务。');
    if (new Set(tasks.map(task => task?.id)).size !== tasks.length) throw new Error('任务编号重复，请先区分各项任务。');
    config = settings(input); occupied = busyBlocks(input.events, config.buffer);
  } catch (error) { const reason = error instanceof Error ? error.message : '规划输入还无法核对。'; return { ok: false, items, unscheduled: tasks.map(task => ({ taskId: task?.id || '', title: task?.title || '', reason })), assumptions: ['当前没有生成可确认方案，也没有写入日历。'] }; }
  const assumptions = [`按${input.workStart ?? RANGE_PLAN_DEFAULTS.workStart}至${input.workEnd ?? RANGE_PLAN_DEFAULTS.workEnd}工作窗口、${config.weekdays.map(day => ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][day]).join('、')}规划。`, `优先按${config.step}分钟对齐，排不下时按分钟核对空档。日程之间预留${config.buffer}分钟。`, '先按优先级和日期排。条件相同时，先排固定时间和空档较少的事项。', `只有明确允许的任务才拆分，未指定最小分段时按${RANGE_PLAN_DEFAULTS.minBlockMinutes}分钟处理；更短的任务保留完整时长。`, '本方案尚未写入日历，用户确认前需要核对最新占用。'];
  const validated: Array<{ task: RangePlanTask; index: number; due: number; windows: Window[]; excluded: Block[]; candidates: number }> = [];
  // 先逐项验证，再排序；空对象等非法任务不能使其他任务在排序阶段抛错。
  for (const [index, task] of tasks.entries()) {
      const problem = taskProblem(task);
      if (problem) {
          unscheduled.push({ taskId: task?.id || '', title: task?.title || '', reason: problem });
          continue;
      }
      const windows = taskWindows(task, config);
      // 禁排窗口只约束本项任务，每一天都扣除，不能变成其他任务的公共占用。
      const excluded = windows.flatMap(window => (task.excludedWindows || []).map(block => ({ start: window.midnight + clock(block.startTime)!, end: window.midnight + clock(block.endTime)! })));
      const due = Math.min(dateMinute(task.deadline) ?? Infinity, dateMinute(task.preferredDate) ?? Infinity);
      const candidates = countCandidateStarts(task, windows, [...occupied, ...excluded]);
      validated.push({ task, index, due, windows, excluded, candidates });
  }
  const ordered = validated.sort((a, b) => (a.task.priority ?? 2) - (b.task.priority ?? 2) ||
      a.due - b.due ||
      Number(Boolean(b.task.startTime)) - Number(Boolean(a.task.startTime)) ||
      a.candidates - b.candidates ||
      a.index - b.index);
  for (const { task, windows, excluded } of ordered) {
      const blocked = [...occupied, ...excluded];
      const step = task.startTime ? 1 : config.step;
      let parts = allocate(task, freeWindows(windows, blocked, step));
      // 对齐只是首选；如果对齐后放不下，保留忙碌、缓冲等硬限制再按分钟查找。
      if (!parts && step > 1)
          parts = allocate(task, freeWindows(windows, blocked, 1));
    if (!parts) { unscheduled.push({ taskId: task.id, title: task.title, reason: unavailableReason(task, windows) }); continue; }
    items.push(...parts.map((part, index) => itemOf(task, part, index, parts.length)));
    occupied.push(...parts.map(part => ({ start: part.start - config.buffer, end: part.end + config.buffer })));
  }
  items.sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
  return { ok: true, items, unscheduled, assumptions };
}

const WEEKDAYS: readonly string[] = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export type SharedAvailabilityDay = {
  day: string;
  blocked: string[];
  earliestStart?: string;
  latestEnd?: string;
  unavailable?: boolean;
};

export type SharedAvailability = {
  durationMinutes: number;
  workStart: string;
  workEnd: string;
  days: SharedAvailabilityDay[];
};

// 只接受本日内的有效时段，结束允许 24:00。
function validBlockedPeriod(period: unknown): period is string {
  if (typeof period !== 'string' || !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(period)) return false;
  const left = clock(period.slice(0, 5));
  const right = clock(period.slice(6), true);
  return left !== null && right !== null && left < right;
}

// 只接收当天时间区间和有限天数，拒绝重复日期、混合日期格式和不完整的时段。
export function normalizeSharedAvailability(value: unknown): SharedAvailability | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { durationMinutes, workStart, workEnd, days } = value as Record<string, unknown>;
  if (typeof workStart !== 'string' || typeof workEnd !== 'string' || typeof durationMinutes !== 'number') return null;
  const start = clock(workStart);
  const end = clock(workEnd, true);
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > DAY ||
    start === null || end === null || start >= end || !Array.isArray(days) || !days.length || days.length > 7) {
    return null;
  }
  const normalized: SharedAvailabilityDay[] = [];
  const seen = new Set<string>();
  for (const entry of days as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const { day, blocked, earliestStart, latestEnd, unavailable } = entry as Record<string, unknown>;
    if (typeof day !== 'string' || seen.has(day) || !Array.isArray(blocked)
      || blocked.length > 96 || !blocked.every(validBlockedPeriod)) return null;
    const weekly = WEEKDAYS.includes(day);
    if (normalized.length ? weekly !== WEEKDAYS.includes(normalized[0].day) || !weekly && dateMinute(day) === null
      : !weekly && dateMinute(day) === null) return null;
    if (earliestStart !== undefined && (typeof earliestStart !== 'string' || clock(earliestStart) === null)
      || latestEnd !== undefined && (typeof latestEnd !== 'string' || clock(latestEnd, true) === null)
      || unavailable !== undefined && typeof unavailable !== 'boolean') return null;
    normalized.push({ day, blocked, earliestStart, latestEnd, unavailable });
    seen.add(day);
  }
  return { durationMinutes, workStart, workEnd, days: normalized };
}

// 把用户给的忙闲表当作临时占用计算，星期表仅映射到虚拟的一周。
export function compareSharedAvailability(input: SharedAvailability): string {
  const weekdayNames = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const days = [...input.days].sort((a, b) => WEEKDAYS.includes(a.day)
    ? WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day) : a.day.localeCompare(b.day));
  for (const { day, blocked, earliestStart, latestEnd, unavailable } of days) {
    if (unavailable) continue;
    const workStart = earliestStart && earliestStart > input.workStart ? earliestStart : input.workStart;
    const workEnd = latestEnd && latestEnd < input.workEnd ? latestEnd : input.workEnd;
    if (workStart >= workEnd) continue;
    const weekday = WEEKDAYS.indexOf(day);
    const date = weekday >= 0 ? new Date(Date.UTC(1970, 0, 5 + weekday)).toISOString().slice(0, 10) : day;
    const dayStart = dateMinute(date);
    if (dayStart === null) continue;
    const events = blocked.map((period, index) => {
      const end = period.slice(6);
      const endAt = end === '24:00'
        ? new Date((dayStart + DAY) * 60000).toISOString().slice(0, 10) + ' 00:00'
        : date + ' ' + end;
      return { id: String(index), title: '已占用', start: date + ' ' + period.slice(0, 5), end: endAt };
    });
    const plan = planRange({
      startDate: date, endDate: date, events, workStart, workEnd,
      weekdays: [new Date(date).getUTCDay()], bufferMinutes: 0, stepMinutes: 1,
      tasks: [{ id: 'shared', title: '共同空档', durationMinutes: input.durationMinutes }],
    });
    const item = plan.items[0];
    if (item) return '按你给的时间表，' + (weekday >= 0 ? weekdayNames[weekday] : date)
      + ' ' + item.startTime + '–' + (item.endDate ? '24:00' : item.endTime) + ' 大家都有空。';
  }
  return '按你给的时间表，没有够 ' + input.durationMinutes + ' 分钟的共同空档。';
}
