// 待办新增回执只描述已保存事项和有回执的微信提醒。
import { naturalDateLabel } from '../reply/event-format.js';
import type {SeedLiteItem} from '../seed-lite/index.js';
import { recurrenceCadence } from '../contract/recurrence.js';

export type SeedCaptureReplyItem=Pick<SeedLiteItem,'title'|'targetDate'|'startTime'|'recurrence'|'reminderAt'|'reminderAtStart'|'durationMinutes'|'durationEstimated'|'priority'|'deadline'|'preferredWindow'|'splitAllowed'|'minBlockMinutes'|'status'>;
type TodoReplyOptions = { presentation?: 'wechat'|'standalone'; now?: string; timezone?: string; scheduledAt?: string; composedStep?: boolean };

// 新接口接收保存结果；旧调用方仍可只传标题。
export function formatSeedCaptureReply(value: string | SeedCaptureReplyItem, options: TodoReplyOptions = {}): string {
  const item:SeedCaptureReplyItem=typeof value==='string'?{title:value}:value;
  if (options.presentation === 'wechat') return formatWechatCapture(item, options);
  const details:string[]=[],window=item.preferredWindow?{morning:'上午',afternoon:'下午',evening:'晚上'}[item.preferredWindow]:'';
  if(item.targetDate)details.push(`目标${dateLabel(item.targetDate)}${window}`);
  else if(window)details.push(`${window}处理`);
  if(item.startTime&&!item.reminderAt&&!item.recurrence)details.push(`记录时间${item.startTime}`);
  if(item.durationMinutes!==undefined) details.push(`${item.durationEstimated?'预计':'用时'}${item.durationMinutes}分钟`);
  if(item.deadline)details.push(`截至${dateLabel(item.deadline)}`);
  if(item.priority!==undefined)details.push({1:'优先处理',2:'普通优先级',3:'低优先级'}[item.priority]);
  if(item.splitAllowed===true)details.push('可拆开');
  else if(item.splitAllowed===false)details.push('一次做完');
  if(item.minBlockMinutes!==undefined&&item.splitAllowed!==false)details.push(`每段至少${item.minBlockMinutes}分钟`);
  const title=item.title.trim(),base=`已记下待办：${title}${/[。！？!?]$/.test(title)?'':'。'}`;
  const reminder=reminderLabel(item);
  return [base,details.length?details.join('，')+'。':'',reminder?`已记录提醒时间：${reminder}；尚未创建日历日程。`:'',item.status==='shelved'?'这项仍在搁置区。':''].filter(Boolean).join('\n');
}

// 微信只确认要盯的事和明确时间，其余排期约束继续由待办保留。
function formatWechatCapture(item: SeedCaptureReplyItem, options: TodoReplyOptions): string {
  const title = item.title.trim();
  const when = formatTodoReminderMoment(options.scheduledAt, options);
  if (when) return `记着了，${when}提醒你${title}。`;
  if (item.reminderAt || reminderLabel(item)) return `记下了「${title}」。微信提醒没设上。`;
  const day = item.targetDate && naturalDateLabel(item.targetDate, options).split('（')[0];
  const window = item.preferredWindow && { morning: '上午', afternoon: '下午', evening: '晚上' }[item.preferredWindow];
  const timing = [day, window, item.startTime].filter(Boolean).join('');
  const deadline = item.deadline && naturalDateLabel(item.deadline, options).split('（')[0];
  if (timing) return `记下了，${timing}处理「${title}」。`;
  if (deadline) return `记下了，「${title}」${deadline}前完成。`;
  return options.composedStep ? `记下了「${title}」。` : '记下了，回头别忘。';
}

// 把投递回执上的绝对时间转回用户钟点，跨日仍会说明日期。
export function formatTodoReminderMoment(value: string | undefined, options: TodoReplyOptions): string | undefined {
  if (!value || !Number.isFinite(Date.parse(value))) return;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: options.timezone || 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(value));
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  const day = [get('year'), get('month'), get('day')].join('-');
  return naturalDateLabel(day, options).split('（')[0] + ` ${get('hour')}:${get('minute')}`;
}

// 日期保留完整年份，避免跨年待办失去原来的日期含义。
function dateLabel(value:string):string{
  const match=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match?`${match[1]}年${Number(match[2])}月${Number(match[3])}日`:value;
}

// 提醒仅回显已保存的时刻与重复条件，不把Seed记录描述成通知队列成功。
function reminderLabel(item:SeedCaptureReplyItem):string{
  if(item.reminderAt)return item.reminderAt;
  if(!item.startTime||item.reminderAtStart!==true||!item.recurrence)return '';
  const { count, until } = item.recurrence;
  const limit = count ? `，共${count}次` : until ? `，截至${until}` : '';
  return `${recurrenceCadence(item.recurrence)} ${item.startTime}${limit}`;
}
