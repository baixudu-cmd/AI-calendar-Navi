// 微信各入口共用待办排序和展示编号，用户可以用刚看到的编号继续交代。
import { localToday, naturalDateLabel, type CalendarEventFormatOptions } from '../reply/event-format.js';
import { formatSeedLiteReminderTime } from '../seed-lite/index.js';
import type { SeedLiteItem } from '../seed-lite/index.js';
import type { ShortTermStateStore } from '../state/index.js';

const DISPLAY_TODOS = '查看待办';

type TodoListOptions = CalendarEventFormatOptions & { today?: string };
export type MobileTodoView = { ids: string[]; shownAt: string };

// 只接受独立的查看指令，连同其他要求的消息交给完整对话。
export function isMobileTodoListRequest(text: string): boolean {
  return text.normalize('NFKC').trim().replace(/[。!！?？]+$/u, '') === DISPLAY_TODOS;
}

// 每项只显示最早需要处理的日期。
function firstRelevantDate(item: SeedLiteItem): string {
  return [item.deadline, item.targetDate, item.reminderAt?.slice(0, 10)].filter(Boolean).sort()[0] || '';
}

// 待办附注已有括号，只留相对日期或月日，不重复加一层。
function shortTodoDate(date: string, options: CalendarEventFormatOptions): string {
  return naturalDateLabel(date, options).split('（', 1)[0];
}

// 每条显示最有用的一个时间提示，保留完整事项名称。
function formatTodo(item: SeedLiteItem, options: CalendarEventFormatOptions): string {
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

// 已到期、今天要处理、有日期、无日期。同一天的事项按原顺序展示。
export function orderMobileTodos(items: readonly SeedLiteItem[], options: TodoListOptions = {}): SeedLiteItem[] {
  const today = options.today || localToday(options.now, options.timezone);
  const bucket = (date: string) => !date ? 3 : !today || date > today ? 2 : date === today ? 1 : 0;
  return items.filter(item => item.status !== 'shelved')
    .map(item => ({ item, date: firstRelevantDate(item) }))
    .sort((left, right) => bucket(left.date) - bucket(right.date) || left.date.localeCompare(right.date))
    .map(({item}) => item);
}

// 记录发送时看到的序号。后续日期变化、插入新事项或删除旧事项都不移动原编号。
export function mobileTodoSnapshot(items: readonly SeedLiteItem[], options: TodoListOptions = {}): MobileTodoView {
  return { ids: orderMobileTodos(items, options).map(item => item.seedId), shownAt: options.now || new Date().toISOString() };
}

// 手动列出待办、早晚报和总览时，保留刚展示的编号。
export function rememberMobileTodoList(state: ShortTermStateStore, items: readonly SeedLiteItem[], options: TodoListOptions): void {
  if (options.presentation === 'wechat') state.update({ todo_list_view: mobileTodoSnapshot(items, options) });
}

// 按最新时间排序列出全部活跃待办。
export function formatMobileTodoList(items: readonly SeedLiteItem[], options: TodoListOptions = {}): string {
  const active = orderMobileTodos(items, options);
  if (!active.length) return '';
  const lines = active.map((item, index) => (index + 1) + '. ' + formatTodo(item, options));
  return ['待办', ...lines].join('\n');
}
