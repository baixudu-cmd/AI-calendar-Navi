// 日程查询先由模型选择日期，再读取真实日历；回复和后续上下文使用同一组事实。
import { dateRange } from './state.mjs';
import { instant } from '../calendar-connectors/time.mjs';

// 绝对时间按工作区时区显示，全天事件保留日期，避免把 UTC 时刻当成本地安排。
function displayTime(value, event, timezone) {
  if (event.allDay || /^\d{4}-\d{2}-\d{2}$/.test(value)) return value.slice(0, 10);
  return new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(instant(value, event.timezone || timezone));
}

// 只将查询日期和公开日程事实送入后续对话，不转发供应商正文或账户凭据。
export async function readCalendarQuery(query, { focus, workspace }) {
  if (!['calendar', 'general'].includes(focus)) throw new Error('当前模式不能查询日历。');
  if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['startDate', 'endDate'].includes(key))) throw new Error('查询日期范围无效。');
  dateRange(query);
  const calendar = await workspace(query);
  const events = calendar.events.map(event => Object.fromEntries(['id', 'calendarId', 'title', 'start', 'end', 'timezone', 'allDay', 'busy', 'location'].filter(key => event[key] !== undefined).map(key => [key, event[key]])));
  const lines = events.map((event, index) => `${index + 1}. ${displayTime(event.start, event, calendar.timezone)}${event.allDay ? ' 全天' : ` 至 ${displayTime(event.end, event, calendar.timezone)}`} ${event.title}${event.location ? `（${event.location}）` : ''}`);
  const reply = [`查询范围：${calendar.range.startDate} 至 ${calendar.range.endDate}。`, events.length ? `已读取 ${events.length} 项日程：` : calendar.complete ? '这段时间没有已记录的日程。' : '目前没有读到日程，但部分来源读取失败，不能确认这段时间为空。', ...lines, ...(!calendar.complete && events.length ? ['部分日历读取失败，当前列表不完整。'] : [])].join('\n');
  return { reply, facts: { kind: 'calendar', range: calendar.range, timezone: calendar.timezone, events, complete: calendar.complete, failedSources: calendar.sourceErrors.length } };
}
