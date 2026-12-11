// 微信待办摘要和展开共用顺序；不改变收件箱的保存顺序或业务编号。
import { naturalDateLabel, type CalendarEventFormatOptions } from '../reply/event-format.js';
import { formatSeedLiteReminderTime } from '../seed-lite/index.js';
import type { SeedLiteItem } from '../seed-lite/index.js';

const PREVIEW_LIMIT = 3;
const DISPLAY_TODOS = '查看待办';

type DisplayTodo = Pick<SeedLiteItem,
  'title' | 'priority' | 'targetDate' | 'deadline' | 'reminderAt' | 'reminderAtStart' | 'recurrence' | 'startTime' | 'status'>;

// 只接受独立的查看指令，连同其他要求的消息交给完整对话。
export function isMobileTodoListRequest(text: string): boolean {
  return text.normalize('NFKC').trim().replace(/[。!！?？]+$/u, '') === DISPLAY_TODOS;
}

// 优先列高优事项，同等级按最早需要处理的日期排。
function firstRelevantDate(item: DisplayTodo): string {
  return [item.deadline, item.targetDate, item.reminderAt?.slice(0, 10)].filter(Boolean).sort()[0] || '';
}

// 待办附注已有括号，只留相对日期或月日，不重复加一层。
function shortTodoDate(date: string, options: CalendarEventFormatOptions): string {
  return naturalDateLabel(date, options).split('（', 1)[0];
}

// 每条显示最有用的一个时间提示，保留完整事项名称。
function formatTodo(item: DisplayTodo, options: CalendarEventFormatOptions): string {
  if (item.reminderAt) {
    const [day, time] = item.reminderAt.split(' ');
    const when = [shortTodoDate(day, options), time].filter(Boolean).join(' ');
    return '· ' + item.title + '（' + when + '提醒）';
  }
  const recurringReminder = formatSeedLiteReminderTime(item);
  if (recurringReminder) return '· ' + item.title + '（' + recurringReminder + '提醒）';
  const date = firstRelevantDate(item);
  const timing = date ? shortTodoDate(date, options) + (date === item.deadline ? '截止' : '') : '';
  return '· ' + item.title + (timing ? '（' + timing + '）' : '');
}

// 总览只展开三项。用户主动查看待办时，列出所有活跃项。
export function formatMobileTodoList(items: readonly DisplayTodo[], options: CalendarEventFormatOptions & { expand?: boolean } = {}): string {
  const active = items.filter(item => item.status !== 'shelved').map(item => ({
    item, day: firstRelevantDate(item) || '9999-12-31', priority: item.priority ?? 2,
  }));
  active.sort((a, b) => Number(b.priority === 1) - Number(a.priority === 1)
    || a.day.localeCompare(b.day) || a.priority - b.priority);
  if (!active.length) return options.expand ? '手头没有待办。' : '';
  const shown = options.expand ? active : active.slice(0, PREVIEW_LIMIT);
  const lines = shown.map(({ item }) => formatTodo(item, options));
  if (shown.length < active.length) lines.push('另有 ' + (active.length - shown.length) + ' 项待办，回“' + DISPLAY_TODOS + '”展开。');
  return ['待办', ...lines].join('\n');
}
