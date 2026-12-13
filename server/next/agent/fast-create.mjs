// 微信队列判断是否跳过合并等待，并为已绑定的待补事项核对钟点。
import { readCopyDate } from '../legacy/contract/copy-date.js';

const clock = '(?:[0-9]{1,2}:[0-9]{2}|(?:[0-9]{1,2}|[零〇一二两三四五六七八九十]{1,3})点(?:半|一刻|三刻|(?:[0-9]{1,2}|[零〇一二两三四五六七八九十]{1,3})分?)?)';
const period = '(?:凌晨|午夜|深夜|夜里|清晨|早晨|早上|上午|中午|下午|傍晚|晚上|夜晚|今晚|明晚)';
// 保留既有的只读清单合并策略，决策工具及查询范围仍由模型选择。
export function eligibleDayListPeriod(context, inputOrigin, focus) {
  const { state, conversation } = context;
  if (focus.mode !== 'all' || inputOrigin.type !== 'text' || inputOrigin.captureRequested ||
      conversation?.pending?.length || state?.active_todo || state?.pending_clarification ||
      state?.pending_resolution || state?.pending_image_draft || state?.pending_plan ||
      state?.turn_receipts?.some(receipt => receipt.status !== 'complete')) return;
  const text = context.text.normalize('NFKC').replace(/\s+/gu, '');
  const match = /^(?:(?:请|麻烦)?(?:帮我)?(?:查一下|看一下|看看|查查|查))?(?:我(?:的)?)?(今天|明天|后天)(?:我|的)?(?:有什么|有哪些|有啥|有什么样的)?(?:日程|安排|行程)(?:有哪些|有什么|怎么样|是什么)?[?？。!！]?$/u.exec(text);
  return match?.[1];
}

// 追问恢复只接受一句中的完整钟点或直接相连的起止，继续使用原时间证据合同。
const exactTime = new RegExp('^(' + period + ')?\\s*(' + clock + ')(?:\\s*(?:到|至|[-—–~])\\s*(' + period + ')?\\s*(' + clock + '))?');

// 只将钟点文字换成候选数字，最终解释早晚由现有时间证据规则判定。
function clockNumber(value) {
  if (/^\d+$/u.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  const raw = value.replaceAll('两','二').replaceAll('〇','零');
  if (!raw.includes('十')) return digits.indexOf(raw);
  const [tens, ones, ...rest] = raw.split('十');
  if (rest.length || tens.length > 1 || ones.length > 1) return NaN;
  return (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0);
}

// 两个候选共享同一个原文证据，只有唯一值时才修复模型的追问。
function verifiedTime(token, evidence, source, hasEvidence) {
  const [rawHour, rawMinute = '0'] = token.split(/[:点]/u);
  const hour = clockNumber(rawHour);
  const minute = ({半:30,一刻:15,三刻:45})[rawMinute] ?? clockNumber(rawMinute.replace(/分$/u,'') || '0');
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) return;
  const candidates = [...new Set([hour, hour % 12, hour % 12 + 12])]
    .map(h => String(h).padStart(2,'0') + ':' + String(minute).padStart(2,'0'))
    .filter(startTime => hasEvidence({startTime,startTimeEvidence:evidence},source));
  return candidates.length === 1 ? candidates[0] : undefined;
}

// 分行核对原话的钟点。范围、无证据时刻及有多个数字解释的钟点不标为已核实。
export function verifiedClocksByLine(source, hasEvidence, clockContext) {
  const pattern = new RegExp('(' + period + ')?\\s*(' + clock + ')', 'gu');
  const datePattern = /\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|(?:下下|本|这|下|上)?(?:周|星期|礼拜)[一二三四五六日天]|今天|明天|后天|当天|当日|同一天/gu;
  let previousDate;
  return source.split(/\r?\n/u).flatMap((line, index) => {
    const text = line.normalize('NFKC').replace(/[ \t]+/gu, '');
    const dates = [...text.matchAll(datePattern)];
    const literal = dates.length === 1 && dates[0].index === 0 ? dates[0][0] : undefined;
    const date = literal && (['当天', '当日', '同一天'].includes(literal) ? previousDate : readCopyDate(literal, clockContext));
    previousDate = date || undefined;
    const times = [...text.matchAll(pattern)].flatMap(([, window, token]) => {
      const evidence = (window || '') + token;
      const time = verifiedTime(token, evidence, text, hasEvidence);
      return time ? [{ time, evidence }] : [];
    });
    return times.length ? [{ line: index + 1, times, ...(date && { date }) }] : [];
  });
}

// 过往、无效区间和只给边界的安排保留原业务，不把缺信息硬凑成日程。
function readFixedSpan(text, implicitPeriod, hasEvidence) {
  const match = exactTime.exec(text);
  if (!match) return;
  const [, startPeriod, startToken, endPeriod, endToken] = match;
  const startTimeEvidence = (startPeriod || '') + startToken;
  // 只借当前草案保存的时段来计算候选；传给日程工具的证据仍然引用本轮原话。
  const inherited = implicitPeriod && !startPeriod;
  const joined = inherited && implicitPeriod + startToken;
  const startTime = inherited ? verifiedTime(startToken,joined,joined,hasEvidence) :
    verifiedTime(startToken,startTimeEvidence,text,hasEvidence);
  if (!startTime) return;
  const endEvidence = endToken && (endPeriod || startPeriod || implicitPeriod || '') + endToken;
  const endTime = endToken && verifiedTime(endToken, endEvidence, endEvidence, hasEvidence);
  if (endToken && (!endTime || endTime <= startTime)) return;
  return {startTime, startTimeEvidence, ...(endTime && {endTime}), length:match[0].length};
}

// 已过的日期或本日钟点交回原来的日期核对，不把旧追问恢复成过去的会议。
function upcomingClock(date, time, context) {
  if (date < context.currentDate) return false;
  if (date > context.currentDate) return true;
  const localTime = new Intl.DateTimeFormat('en-GB',{timeZone:context.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(context.now));
  return time > localTime;
}

// 只有模型已经认出待新建事件且误问时间时，才用原话补齐并交回普通创建校验。
export function recoverClockClarification(action, context, pending, hasEvidence) {
  if (typeof hasEvidence !== 'function' || action.type !== 'clarify' || action.resolution ||
      ['hold','review'].includes(action.responseMode) || !action.missing?.length ||
      action.missing.some(field => !['startTime','endTime','timePeriod'].includes(field))) return;
  if (!pending || pending.status || pending.confirmationExpired || ['hold', 'review'].includes(pending.responseMode)
      || !pending.missing.includes('startTime') || pending.missing.some(field => !['startTime', 'endTime'].includes(field))
      || !pending.draft.title || !pending.draft.date) return;
  const text = context.text.normalize('NFKC').replace(/[ \t]+/gu, '').trim();
  const window = { morning: '上午', afternoon: '下午', evening: '晚上' }[pending.draft.preferredWindow];
  const span = readFixedSpan(text, window, hasEvidence);
  // 这一轮只接受钟点补充。还有其他内容就交给完整决策，避免少办一件。
  if (!span || !upcomingClock(pending.draft.date, span.startTime, context)
      || !/^(?:吧|就好|就行)?[。!！]*$/u.test(text.slice(span.length))) return;
  if ((pending.missing.includes('endTime') || action.missing.includes('endTime')) && !span.endTime) return;
  const draft = action.createDraft || {};
  const timeKeys = ['startTime', 'endTime', 'startTimeEvidence', 'unqualifiedStartTime'];
  if (Object.entries(draft).some(([key, value]) => !timeKeys.includes(key)
      && JSON.stringify(value) !== JSON.stringify(pending.draft[key]))) return;
  if ((draft.startTime && draft.startTime !== span.startTime) || (draft.endTime && draft.endTime !== span.endTime)) return;
  const { length, ...times } = span;
  return { ...times, continuationId: pending.id };
}

// 模型决定是不是在约时间。这里仅核对单场给出的钟点，缺日期或时段时只能生成追问。
export function missingClockChoice({ text, currentDate, localClock, conversation }, lines, action, parameters) {
  if (!localClock || text.includes('\n') || !['create_event', 'clarify'].includes(action.type)) return;
  if (action.resolution || ['hold', 'review'].includes(action.responseMode)
      || action.missing?.some(field => !['date', 'startTime', 'timePeriod'].includes(field))) return;
  const raw = text.normalize('NFKC').replace(/\s+/gu, '');
  if (/\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}|\d{1,2}[日号]|(?:周|星期|礼拜)[一二三四五六日天]|今天|今晚|今早|明天|明早|明晚|后天|昨天|昨日/u.test(raw)) return;
  const fields = action.event || action.createDraft;
  if (!fields?.title || fields.endDate || fields.endTime || fields.sourceIds || parameters.sourceTodo || parameters.periodContextId) return;
  const id = parameters.continuationId ?? parameters.createDraft?.continuationId;
  const pending = id && conversation.pending.find(item => item.id === id);
  if (id && (!pending || pending.status || pending.confirmationExpired || pending.draft.preferredWindow ||
      pending.draft.startTime || !pending.missing.includes('startTime') ||
      pending.missing.some(field => !['date', 'startTime'].includes(field)) ||
      pending.draft.date && pending.draft.date !== currentDate)) return;
  if (!id && conversation.pending.length) return;
  const { date, startTime, unqualifiedStartTime, startTimeEvidence, ...draft } = fields;
  if (date && date !== currentDate && conversation.turns.length && !pending) return;
  const args = { responseMode: 'ask', ...(id && { continuationId: id }) };
  if (!lines.length && action.type === 'clarify' && !id && !startTime && !unqualifiedStartTime) {
    const end = { morning: '12:00', afternoon: '18:00' }[draft.preferredWindow];
    if (end && localClock >= end) return { ...args, missing: ['date','startTime'], createDraft: draft };
    return;
  }
  if (lines.length !== 1 || lines[0].times.length !== 1) return;
  const { time, evidence } = lines[0].times[0];
  if (time >= localClock || startTime && startTime !== time || unqualifiedStartTime && unqualifiedStartTime !== time) return;
  const hour = Number(time.slice(0, 2));
  const bare = hour >= 6 && hour < 12 && !/^0\d/u.test(evidence)
    && !new RegExp(period, 'u').test(raw);
  if (bare && localClock < String(hour + 12) + time.slice(2)) {
    return { ...args, missing: ['timePeriod'], createDraft: {
      ...draft, ...(pending?.draft.date && { date: pending.draft.date }),
      unqualifiedStartTime: time, startTimeEvidence: evidence,
    } };
  }
  if (!pending?.draft.date) return { ...args, missing: ['date'], createDraft: {
    ...draft, startTime: time, startTimeEvidence: evidence,
  } };
}
