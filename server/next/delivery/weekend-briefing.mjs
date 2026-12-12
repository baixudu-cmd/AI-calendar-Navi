// 周末静默只查本人的提醒，周报只读日历，不单独生成投递。
import { getTodoReminder } from '../core/todo-reminders.mjs';
import { formatEveningTodoReview, selectEveningTodoReview } from '../legacy/watchlist-pullback/evening-review.js';

const DAY = 86_400_000;
const WEEK_READ_TIMEOUT_MS = 4000;
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

// 已取消、送达或结果未知的提醒不打扰用户。待办日期按个人日历日比较。
export async function isQuietMorning({ active, today, timezone, repository, scope }) {
  if (active.some(item => item.deadline && item.deadline <= today || item.targetDate && item.targetDate <= today)) return false;
  if (!active.some(item => item.reminderAt)) return true;
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, dateStyle: 'short' });
  return repository.transaction(scope, async tx => {
    const jobs = (await tx.get('core_user', 'reminders'))?.data.jobs || [];
    for (const job of jobs) {
      if (!job.todo || job.status !== 'pending' || job.deliveryUncertain ||
          !Number.isFinite(Date.parse(job.dueAt)) || localDate.format(Date.parse(job.dueAt)) !== today) continue;
      const reminder = await getTodoReminder(tx, job.todo.seedId);
      if (reminder?.status === 'scheduled' && reminder.dueAt === job.dueAt) return false;
    }
    return true;
  });
}

// 下周只做一次范围读取。不能确定日期或没有读全时，保留原晚报。
export async function nextWeekSummary({ adapter, modules, monday }) {
  const start = Date.parse(monday);
  const dates = WEEKDAYS.map((_, i) => new Date(start + i * DAY).toISOString().slice(0, 10));
  let timer;
  try {
    const result = await Promise.race([
      adapter.listEvents({ range: { startDate: monday, endDate: dates.at(-1) } }),
      new Promise(resolve => { timer = setTimeout(resolve, WEEK_READ_TIMEOUT_MS); }),
    ]);
    if (!modules.completeness.hasCompleteCalendarList(result)) return;
    const counts = WEEKDAYS.map(label => ({ label, count: 0 }));
    for (const event of result.data) {
      const date = event.start.slice(0, 10);
      // 跨周日程只计一次，归入它在下周占用的第一天。
      const index = date < monday && event.end?.slice(0, 10) >= monday ? 0 : dates.indexOf(date);
      if (index < 0) return;
      counts[index].count++;
    }
    const count = result.data.length;
    if (!count) return { count, text: '下周暂时没有日程。' };
    const top = Math.max(...counts.map(day => day.count));
    const busiest = counts.filter(day => day.count === top).slice(0, 2);
    const days = busiest.map(day => day.label).join('、');
    if (count === 1) return { count, text: '下周只有 1 场，在' + days + '。' };
    const highlight = days + (busiest.length === 2 ? '各有 ' : '最忙，有 ') + top + ' 场';
    return { count, text: '下周共 ' + count + ' 场，' + highlight + '。' };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// 保留原晚报问题的回复锚点。已问过的老待办只轻提一件，避免同一件事连问两次。
export function withWeekOverview(message, week, active, reviewedItem, { now, today, timezone }) {
  if (!week) return message;
  const lines = [week.text];
  const idle = item => {
    const changed = Math.max(Date.parse(item.updatedAt) || 0, Date.parse(item.createdAt) || 0);
    return changed > 0 && now - changed > 7 * DAY;
  };
  // 已排好后续时间的待办不重复催促。周报提及不替换原来的待办追问目标。
  const item = reviewedItem ?? selectEveningTodoReview(
    active.map(item => ({ ...item, lastEveningReviewAt: undefined })),
    { now: new Date(now).toISOString(), today, timezone },
  );
  if (item && idle(item)) {
    if (reviewedItem) {
      const question = '\n\n' + formatEveningTodoReview(item);
      if (message.endsWith(question)) message = message.slice(0, -question.length);
    }
    const title = [...item.title.trim().replace(/\s+/gu, ' ')].slice(0, 60).join('');
    lines.push('「' + title + '」超过一周没动了，下周看是安排掉还是先放一放。');
  }
  return [message, lines.join('\n')].join('\n\n');
}
