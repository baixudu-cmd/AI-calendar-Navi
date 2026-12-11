// 待办新增回执只描述实际保存的字段，不生成排期、不承诺提醒送达。
import { naturalDateLabel } from '../reply/event-format.js';
import { formatReplyDuration } from '../dialogue/reply-tone.js';
import type {SeedLiteItem} from '../seed-lite/index.js';
import type {RecurrenceRuleDraft} from '../contract/index.js';

export type SeedCaptureReplyItem=Pick<SeedLiteItem,'title'|'targetDate'|'startTime'|'recurrence'|'reminderAt'|'reminderAtStart'|'durationMinutes'|'durationEstimated'|'priority'|'deadline'|'preferredWindow'|'splitAllowed'|'minBlockMinutes'|'status'>;

// 新接口接收保存结果；旧调用方仍可只传标题。
export function formatSeedCaptureReply(value: string | SeedCaptureReplyItem, options: {presentation?: 'wechat'|'standalone'; now?: string; timezone?: string} = {}): string {
  const wechat = options.presentation === 'wechat';
  const item:SeedCaptureReplyItem=typeof value==='string'?{title:value}:value;
  const details:string[]=[],window=item.preferredWindow?{morning:'上午',afternoon:'下午',evening:'晚上'}[item.preferredWindow]:'';
  if(item.targetDate && wechat) details.push((options.now ? naturalDateLabel(item.targetDate, options) : dateLabel(item.targetDate)) + window + '处理');
  else if(item.targetDate)details.push(`目标${dateLabel(item.targetDate)}${window}`);
  else if(window)details.push(`${window}处理`);
  if(item.startTime&&!item.reminderAt&&!item.recurrence)details.push(`记录时间${item.startTime}`);
  if(item.durationMinutes !== undefined && wechat) {
    details.push((item.durationEstimated ? '预计需要' : '需要') + (formatReplyDuration(item.durationMinutes) || item.durationMinutes + '分钟'));
  } else if(item.durationMinutes!==undefined) details.push(`${item.durationEstimated?'预计':'用时'}${item.durationMinutes}分钟`);
  if(item.deadline)details.push(`截至${dateLabel(item.deadline)}`);
  if(item.priority!==undefined)details.push({1:'优先处理',2:'普通优先级',3:'低优先级'}[item.priority]);
  if(item.splitAllowed===true)details.push('可拆开');
  else if(item.splitAllowed===false)details.push('一次做完');
  if(item.minBlockMinutes!==undefined&&item.splitAllowed!==false)details.push(`每段至少${item.minBlockMinutes}分钟`);
  const title=item.title.trim(),base=wechat ? '我先把“' + title + '”记在待办里。' : `已记下待办：${title}${/[。！？!?]$/.test(title)?'':'。'}`;
  const reminder=reminderLabel(item);
  return [base,details.length?details.join('，')+'。':'',reminder?`已记录提醒时间：${reminder}；尚未创建日历日程。`:'',item.status==='shelved'?'这项仍在搁置区。':''].filter(Boolean).join('\n');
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
  return `${recurrenceLabel(item.recurrence)} ${item.startTime}${item.recurrence.count?`，共${item.recurrence.count}次`:''}`;
}

// 间隔大于1时必须保留，不能把隔日或隔周规则简化成每天或每周。
function recurrenceLabel(rule:RecurrenceRuleDraft):string{
  const interval=rule.interval||1;
  if(rule.frequency==='daily')return interval===1?'每天':`每${interval}天`;
  const labels={MO:'一',TU:'二',WE:'三',TH:'四',FR:'五',SA:'六',SU:'日'};
  return `${interval===1?'每':`每${interval}周的`}${rule.byWeekday.map(day=>'周'+labels[day]).join('、')}`;
}
