// 本模块校验一天规划并分配时间，供服务器生成草案和提交前复核使用，不写入日历。

// 检查日期是否真实存在，避免日期溢出后被自动改成下个月。
function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('日期格式应为 YYYY-MM-DD');
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Error('日期不存在');
  return value;
}

// 将时间转成当天分钟数，仅结束时间允许使用 24:00。
function minuteValue(value, allowMidnight = false) {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) throw new Error('时间格式应为 HH:mm');
  const [hour, minute] = value.split(':').map(Number);
  if (minute > 59 || hour > 23 && !(allowMidnight && hour === 24 && minute === 0)) throw new Error('时间超出有效范围');
  return hour * 60 + minute;
}

// 将当天分钟数转成时间，保留当天结束处的 24:00。
function timeValue(minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

// 只接收规划所需字段，不把额外配置和模型输出直接交给执行层。
export function validatePlanningRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('缺少规划参数');
  const date = dateValue(input.date);
  const start = minuteValue(input.startTime);
  const end = minuteValue(input.endTime, true);
  const breakStart = minuteValue(input.breakStart);
  const breakEnd = minuteValue(input.breakEnd, true);
  if (start >= end) throw new Error('工作结束时间必须晚于开始时间');
  if (breakStart >= breakEnd || breakStart < start || breakEnd > end) throw new Error('午休必须位于工作时间内，结束时间必须晚于开始时间');
  if (!Number.isInteger(input.bufferMinutes) || input.bufferMinutes < 0 || input.bufferMinutes > 60) throw new Error('缓冲时间应为 0 到 60 分钟');
  if (typeof input.instructions !== 'string' || input.instructions.length > 12000) throw new Error('规划说明应为不超过 12000 字的文字');
  const result = { date, startTime: input.startTime, endTime: input.endTime, breakStart: input.breakStart, breakEnd: input.breakEnd, bufferMinutes: input.bufferMinutes, instructions: input.instructions.trim() };
  if (input.previousToken !== undefined) {
    if (typeof input.previousToken !== 'string' || input.previousToken.length > 48 * 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(input.previousToken)) throw new Error('上一版规划标识无效');
    result.previousToken = input.previousToken;
  }
  return result;
}

// 校验任务并保留必要字段，使时间分配只使用明确的任务约束。
function taskValue(task) {
  if (!task || typeof task !== 'object' || typeof task.taskId !== 'string' || !task.taskId.trim() || task.taskId.length > 200) throw new Error('任务标识无效');
  if (typeof task.title !== 'string' || !task.title.trim() || task.title.length > 500) throw new Error('任务名称应为 1 到 500 字');
  if (!Number.isInteger(task.durationMinutes) || task.durationMinutes < 1 || task.durationMinutes > 1440) throw new Error('任务时长应为 1 到 1440 分钟');
  if (![1, 2, 3].includes(task.priority)) throw new Error('任务优先级应为 1、2 或 3');
  const result = { taskId: task.taskId, title: task.title.trim(), durationMinutes: task.durationMinutes, priority: task.priority };
  for (const key of ['earliestStart', 'latestEnd', 'fixedStart']) {
    if (task[key] !== undefined) { minuteValue(task[key], key === 'latestEnd'); result[key] = task[key]; }
  }
  if (task.sourceId !== undefined) {
    if (typeof task.sourceId !== 'string' || task.sourceId.length > 500) throw new Error('任务来源标识无效');
    result.sourceId = task.sourceId;
  }
  if (task.assumedDuration !== undefined) {
    if (typeof task.assumedDuration !== 'boolean') throw new Error('任务时长假设标记无效');
    result.assumedDuration = task.assumedDuration;
  }
  return result;
}

// 根据指定时区取得当前日期及可安排的第一分钟。
function currentLocal(now, timezone) {
  if (now === undefined || now === null || !timezone) throw new Error('缺少当前时间或时区');
  const value = new Date(now);
  if (Number.isNaN(value.getTime())) throw new Error('当前时间无效');
  let parts;
  try { parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(value); }
  catch { throw new Error('规划时区无效'); }
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { date: `${fields.year}-${fields.month}-${fields.day}`, minute: Number(fields.hour) * 60 + Number(fields.minute) + (Number(fields.second) > 0 || value.getUTCMilliseconds() > 0 ? 1 : 0) };
}

// 将服务器的稳定日期时间转换成用于比较的数值，不引入本机时区。
function stampValue(value, allowMidnight = false) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) throw new Error('已有日程的日期时间无效');
  const date = dateValue(value.slice(0, 10));
  return Date.parse(`${date}T00:00:00Z`) / 60000 + minuteValue(value.slice(11), allowMidnight);
}

// 选出与规划当天相交的日程，跨午夜日程按当天边界参与避让。
function busyValues(busy, date) {
  if (!Array.isArray(busy)) throw new Error('已有日程应为列表');
  const origin = Date.parse(`${date}T00:00:00Z`) / 60000;
  return busy.flatMap(event => {
    if (event?.busy === false) return [];
    if (!event || typeof event.id !== 'string' || typeof event.title !== 'string') throw new Error('已有日程信息不完整');
    const start = stampValue(event.start) - origin;
    const end = stampValue(event.end, true) - origin;
    if (end <= start) throw new Error('已有日程结束时间必须晚于开始时间');
    if (end <= 0 || start >= 1440) return [];
    return [{ event: { id: event.id, title: event.title, start: event.start, end: event.end }, start: Math.max(0, start), end: Math.min(1440, end) }];
  });
}

// 计算任务在工作窗口和自身限制内允许使用的时间范围。
function taskBounds(task, request, current) {
  let start = minuteValue(request.startTime);
  if (request.date < current.date) start = 1440;
  else if (request.date === current.date) start = Math.max(start, current.minute);
  if (task.earliestStart !== undefined) start = Math.max(start, minuteValue(task.earliestStart));
  const end = Math.min(minuteValue(request.endTime, true), task.latestEnd === undefined ? 1440 : minuteValue(task.latestEnd, true));
  return { start, end };
}

// 判断任务是否触碰占用时间，同时为会议和其他任务保留指定缓冲。
function touches(start, end, block) {
  return start < block.end + block.buffer && end > block.start - block.buffer;
}

// 从最早允许时间开始查找完整空档，不拆分任务。
function findSlot(task, bounds, blocks) {
  let start = task.fixedStart === undefined ? bounds.start : minuteValue(task.fixedStart);
  if (start < bounds.start) return null;
  for (const block of [...blocks].sort((a, b) => a.start - a.buffer - (b.start - b.buffer))) {
    if (touches(start, start + task.durationMinutes, block)) {
      if (task.fixedStart !== undefined) return null;
      start = block.end + block.buffer;
    }
  }
  return start + task.durationMinutes <= bounds.end ? start : null;
}

// 为任务生成当天草案，固定任务优先，其他任务按优先级和原顺序分配。
export function buildDayPlan({ request: input, tasks, busy, now, timezone }) {
  const request = validatePlanningRequest(input);
  const current = currentLocal(now, timezone);
  if (!Array.isArray(tasks) || tasks.length > 12) throw new Error('一次最多规划 12 个任务');
  const normalized = tasks.map(taskValue);
  if (new Set(normalized.map(task => task.taskId)).size !== normalized.length) throw new Error('任务标识不能重复');
  const relevant = busyValues(busy, request.date);
  const blocks = relevant.map(event => ({ ...event, buffer: request.bufferMinutes }));
  blocks.push({ start: minuteValue(request.breakStart), end: minuteValue(request.breakEnd, true), buffer: 0 });
  const items = [], unscheduled = [], assumptions = [];
  const ordered = normalized.map((task, index) => ({ task, index })).sort((a, b) => Number(b.task.fixedStart !== undefined) - Number(a.task.fixedStart !== undefined) || (a.task.fixedStart === undefined ? b.task.priority - a.task.priority : 0) || a.index - b.index);
  for (const { task } of ordered) {
    if (task.assumedDuration) assumptions.push(`“${task.title}”暂按 ${task.durationMinutes} 分钟安排，可以修改。`);
    const start = findSlot(task, taskBounds(task, request, current), blocks);
    if (start === null) {
      const reason = request.date < current.date ? '规划日期已经过去' : task.fixedStart !== undefined ? '固定时间已过、超出限制，或与已有安排及缓冲冲突' : '符合时间限制的连续空档不足';
      unscheduled.push({ ...task, reason });
      continue;
    }
    const end = start + task.durationMinutes;
    items.push({ ...task, startTime: timeValue(start), endTime: timeValue(end) });
    blocks.push({ start, end, buffer: request.bufferMinutes });
  }
  items.sort((a, b) => minuteValue(a.startTime) - minuteValue(b.startTime));
  return { date: request.date, timezone, startTime: request.startTime, endTime: request.endTime, breakStart: request.breakStart, breakEnd: request.breakEnd, bufferMinutes: request.bufferMinutes, items, unscheduled, busy: relevant.map(value => value.event), assumptions };
}

// 提交前用最新日程复核草案，拒绝过期、冲突或被修改成无效时间的任务。
export function validatePlanAgainstBusy(plan, busy, now) {
  if (!plan || !Array.isArray(plan.items) || plan.items.length > 12) throw new Error('规划草案无效');
  const request = validatePlanningRequest({ ...plan, instructions: '' });
  const current = currentLocal(now, plan.timezone);
  if (request.date < current.date) throw new Error('规划日期已经过去，请重新规划');
  const blocks = busyValues(busy, request.date).map(event => ({ ...event, buffer: request.bufferMinutes }));
  blocks.push({ start: minuteValue(request.breakStart), end: minuteValue(request.breakEnd, true), buffer: 0 });
  const ids = new Set();
  for (const item of plan.items) {
    const task = taskValue(item);
    if (ids.has(task.taskId)) throw new Error('草案含有重复任务，请重新规划');
    ids.add(task.taskId);
    const start = minuteValue(item.startTime), end = minuteValue(item.endTime, true);
    const bounds = taskBounds(task, request, current);
    if (end - start !== task.durationMinutes || start < bounds.start || end > bounds.end || task.fixedStart !== undefined && start !== minuteValue(task.fixedStart)) throw new Error(`“${task.title}”的时间已经过期或不符合时长及时间限制，请重新规划`);
    if (blocks.some(block => touches(start, end, block))) throw new Error(`“${task.title}”与最新日程、午休或其他任务的缓冲冲突，请重新规划`);
    blocks.push({ start, end, buffer: request.bufferMinutes });
  }
  return plan;
}
