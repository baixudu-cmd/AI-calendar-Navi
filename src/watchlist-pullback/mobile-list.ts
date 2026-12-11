// 微信各入口共用完整的待办列表和收件箱编号。
import { naturalDateLabel, type CalendarEventFormatOptions } from '../reply/event-format.js';
import { formatSeedLiteReminderTime } from '../seed-lite/index.js';
import type { SeedLiteItem } from '../seed-lite/index.js';

const DISPLAY_TODOS = '查看待办';

type DisplayTodo = Pick<SeedLiteItem,
  'title' | 'targetDate' | 'deadline' | 'reminderAt' | 'reminderAtStart' | 'recurrence' | 'startTime' | 'status'>;

// 只接受独立的查看指令，连同其他要求的消息交给完整对话。
export function isMobileTodoListRequest(text: string): boolean {
  return text.normalize('NFKC').trim().replace(/[。!！?？]+$/u, '') === DISPLAY_TODOS;
}

// 每项只显示最早需要处理的日期。
function firstRelevantDate(item: DisplayTodo): string {
  return [item.deadline, item.targetDate, item.reminderAt?.slice(0, 10)].filter(Boolean).sort()[0] || '';
}

// 待办附注已有括号，只留相对日期或月日，不重复加一层。
function shortTodoDate(date: string, options: CalendarEventFormatOptions): string {
  return naturalDateLabel(date, options).split('（', 1)[0];
}

// 每条显示最有用的一个时间提示，保留完整事项名称。
function formatTodo(item: DisplayTodo, options: CalendarEventFormatOptions): string {
  const title = item.title.replace(/\s+/gu, ' ').trim();
  if (item.reminderAt) {
    const [day, time] = item.reminderAt.split(' ');
    const when = [shortTodoDate(day, options), time].filter(Boolean).join(' ');
    return title + '（' + when + '提醒）';
  }
  const recurringReminder = formatSeedLiteReminderTime(item);
  if (recurringReminder) return title + '（' + recurringReminder + '提醒）';
  const date = firstRelevantDate(item);
  const timing = date ? shortTodoDate(date, options) + (date === item.deadline ? '截止' : '') : '';
  return title + (timing ? '（' + timing + '）' : '');
}

// 先过滤搁置项，再按 state.seed_items 的原有顺序编号。
export function formatMobileTodoList(items: readonly DisplayTodo[], options: CalendarEventFormatOptions = {}): string {
  const active = items.filter(item => item.status !== 'shelved');
  if (!active.length) return '';
  const lines = active.map((item, index) => (index + 1) + '. ' + formatTodo(item, options));
  return ['待办', ...lines].join('\n');
}
