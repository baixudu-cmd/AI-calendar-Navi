// 只为原话明确授权的单场新建缩小模型工具范围，执行仍走原日程服务。
const clock = '(?:[0-9]{1,2}:[0-9]{2}|(?:[0-9]{1,2}|[零〇一二两三四五六七八九十]{1,3})点(?:半|一刻|三刻|(?:[0-9]{1,2}|[零〇一二两三四五六七八九十]{1,3})分?)?)';
const period = '(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上)';
const leadingTime = new RegExp('^(今天|明天|后天)\\s*(' + period + ')?\\s*(' + clock + ')(?:\\s*(?:到|至|[-—–~])\\s*(' + period + ')?\\s*(' + clock + '))?');
const extraTime = new RegExp(clock + '|今天|明天|后天|昨天|周[一二三四五六日天]|\\d{1,2}月\\d{1,2}日');
const creation = '(?:帮我(?:记(?:一下|下来|下)|记个日程|加(?:到|进)日历|新增一场)|(?:加到|加进|记进|写入)日历|记个日程|请记录|安排一场)';
const createAtHead = new RegExp('^' + creation + '[，,:：\\s]*');
const createAtEnd = new RegExp('[，,\\s]*' + creation + '[。!！\\s]*$');
const needsFull = /[?？;；\n\r“”「」]|(?:如果|要是|有空|是否|能否|可能|先别|别记|不要|不用|不记|不急|无需|先看看|看看|帮我查|想知道|再确认|取消|改到|改成|改期|挪到|刚才|上一场|那场|照旧|不变|分别|各自|两个|两场|多个|还有|另外|顺便|再加|以及|或者|否则|每周|每天|重复|提醒|半小时|小时|分钟|刻钟|全天|请先|联系|通知|发给|发邮件|代我|抄送|给他发|以后|以前|之后|之前|左右|最早|最晚|差不多|之间)/;
const reliesOnHistory = /上次|上回|前面|原来|原定|老地方|同上|那个地点|同一个地方|照常|如常|还是那里/;

// 当前上下文涉及续接或一个请求含多个动作时，完整流程保留所有业务选择。
function canVerifySingleTurn(context, inputOrigin, focus, readOnly = false) {
  const {state, conversation, confirmationCandidates, pendingCombinedOperations, currentDate} = context;
  return focus.mode === 'all' && inputOrigin.type === 'text' && !inputOrigin.captureRequested &&
    !context.calendarInspection && (readOnly || !conversation?.partial) && !conversation?.pending?.length && !confirmationCandidates?.length &&
    !pendingCombinedOperations?.length && !state?.active_todo && !state?.pending_clarification &&
    !state?.pending_resolution && !state?.pending_image_draft && !state?.pending_plan &&
    !state?.turn_receipts?.some(receipt => receipt.status !== 'complete') && /^\d{4}-\d{2}-\d{2}$/.test(currentDate);
}

// 用模型上下文里已经核过时区的当地日期计算单日范围。
function relativeDate(today, relative) {
  const offset = ['今天','明天','后天'].indexOf(relative);
  return new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
}

// 只有完整的一日清单问句才缩小工具集合，查询时段、某一项或接上文时使用完整工具。
export function eligibleDayList(context, inputOrigin, focus) {
  if (!canVerifySingleTurn(context,inputOrigin,focus,true)) return;
  const text = context.text.normalize('NFKC').replace(/\s+/gu,'');
  const match = /^(?:(?:请|麻烦)?(?:帮我)?(?:查一下|看一下|看看|查查|查))?(?:我(?:的)?)?(今天|明天|后天)(?:我|的)?(?:有什么|有哪些|有啥|有什么样的)?(?:日程|安排|行程)(?:有哪些|有什么|怎么样|是什么)?[?？。!！]?$/u.exec(text);
  return match && relativeDate(context.currentDate, match[1]);
}

// 省略“记录”的交代只接受一个独立活动，关闭涉及代词、条件和未决状态的快捷入口。
export function eligibleFastCreate(context, inputOrigin, focus, allowImplicit = false) {
  if (!canVerifySingleTurn(context,inputOrigin,focus)) return;
  const {text,currentDate} = context;
  const normalized = text.normalize('NFKC').trim();
  if (normalized.length > 180 || needsFull.test(normalized) || reliesOnHistory.test(normalized)) return;
  const body = normalized.replace(createAtHead, '').replace(createAtEnd, '').trim();
  const implicit = body === normalized;
  if (implicit && !allowImplicit) return;
  const match = leadingTime.exec(body);
  if (!match) return;
  const [, relative, startPeriod, start, endPeriod, end] = match;
  const detail = body.slice(match[0].length).replace(/^[,，:\s]+/, '');
  if (!/\p{L}/u.test(detail) || extraTime.test(detail) || /^(?:到|至|[-—–~]|[0-9])/.test(detail) || detail.replace(/[。!！]+$/,'').includes('。')) return;
  if (implicit && (!/^(?:(?:和|跟|与)[\p{L}·]{1,12})?(?:开会|吃饭|通话|面谈|见面|开早会|开例会|开周会)[。!！]?$/u.test(detail) ||
      context.secretaryContext?.confirmedMemory?.entries?.length || context.pendingWriteChecks?.items?.length ||
      /(?:他|她|他们|她们|对方|上次|刚才|那位|还|也|再|别|不|要|想|能|会不会|怎么|谁|哪)/u.test(detail))) return;
  const date = relativeDate(currentDate,relative);
  return { implicit, date, start: (startPeriod || '') + start, end: end && (endPeriod || startPeriod || '') + end, detail, locationExpected: /^(?:就在|在)/.test(detail) };
}

// 日期和两个端点都回核原话，无法逐项核对时交回完整模型；这里从不写日历。
export function matchesFastCreate(draft, known, context, hasStartTimeEvidence) {
  if (typeof hasStartTimeEvidence !== 'function' || draft.date !== known.date ||
      draft.endDate !== undefined && draft.endDate !== known.date ||
      Object.keys(draft).some(key => !['date','title','startTime','startTimeEvidence','endTime','endDate','location','notes'].includes(key))) return false;
  const matches = (literal, time) => hasStartTimeEvidence({ startTime: time, startTimeEvidence: literal }, literal);
  if (!matches(known.start, draft.startTime) || (known.end ? !matches(known.end, draft.endTime) || draft.endTime <= draft.startTime : draft.endTime !== undefined)) return false;
  if (known.date === context.currentDate) {
    const clockNow = new Intl.DateTimeFormat('en-GB',{timeZone:context.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(context.now));
    if (draft.startTime <= clockNow) return false;
  }
  const source = known.detail.replace(/\s/g, '');
  if (typeof draft.title !== 'string' || !draft.title.trim() || !source.includes(draft.title.normalize('NFKC').replace(/\s/g,''))) return false;
  if (known.implicit && (source.replace(/[。!！]+$/u,'') !== draft.title.normalize('NFKC').replace(/\s/g,'') ||
      draft.location !== undefined || draft.notes !== undefined)) return false;
  if (known.locationExpected && !draft.location) return false;
  return ['location','notes'].every(key => draft[key] === undefined ||
    typeof draft[key] === 'string' && draft[key].trim() && source.includes(draft[key].normalize('NFKC').replace(/\s/g, '')));
}

// 追问恢复只接受一句中的完整钟点或直接相连的起止，继续使用原时间证据合同。
const exactTime = new RegExp('^(' + period + ')?\\s*(' + clock + ')(?:\\s*(?:到|至|[-—–~])\\s*(' + period + ')?\\s*(' + clock + '))?');
const explicitDay = /^(今天|明天|后天|今早|明早|今晚|明晚)\s*/u;
const unsafeRemainder = /[不没否吗么呢]|别|暂定|大概|预计|计划中|改为|推迟|提前到|挪到|查一下|有什么|什么安排|几场|几时|几点|能否|怎么|哪[场天次个]|原本|原定|本来|看情况|想问|(?:到|至)$/;
const assumedDayPeriod = {今早:'早上',明早:'早上',今晚:'晚上',明晚:'晚上'};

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

// 过往、无效区间和只给边界的安排保留原业务，不把缺信息硬凑成日程。
function readFixedSpan(text, source, implicitPeriod, shorthand, hasEvidence) {
  const match = exactTime.exec(text);
  if (!match) return;
  const [, startPeriod, startToken, endPeriod, endToken] = match;
  const startTimeEvidence = shorthand && !startPeriod ? shorthand + startToken : (startPeriod || '') + startToken;
  // 只借当前草案保存的时段来计算候选；传给日程工具的证据仍然引用本轮原话。
  const inherited = implicitPeriod && !shorthand && !startPeriod;
  const joined = inherited && implicitPeriod + startToken;
  const startTime = inherited ? verifiedTime(startToken,joined,joined,hasEvidence) :
    verifiedTime(startToken,startTimeEvidence,source,hasEvidence);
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
  const clockText = context.text.normalize('NFKC').replace(/[ \t]+/gu,'').trim();
  if (!clockText || clockText.length > 180 || needsFull.test(clockText) || reliesOnHistory.test(clockText)) return;
  const draft = action.createDraft || {};
  if (pending) {
    if (pending.status || pending.confirmationExpired || ['hold','review'].includes(pending.responseMode) ||
        !pending.missing.includes('startTime') || pending.missing.some(field => !['startTime','endTime'].includes(field)) ||
        !pending.draft.title || !pending.draft.date) return;
    const window = {morning:'上午',afternoon:'下午',evening:'晚上'}[pending.draft.preferredWindow];
    const span = readFixedSpan(clockText,clockText,window,undefined,hasEvidence);
    if (!span || !upcomingClock(pending.draft.date,span.startTime,context) ||
        (pending.missing.includes('endTime') || action.missing.includes('endTime')) && !span.endTime ||
        !/^(?:吧|就好|就行)?[。!！]*$/u.test(clockText.slice(span.length)) ||
        Object.entries(draft).some(([key,value]) => !['startTime','endTime','startTimeEvidence','unqualifiedStartTime'].includes(key) &&
          JSON.stringify(value) !== JSON.stringify(pending.draft[key])) ||
        (draft.startTime && draft.startTime !== span.startTime) || (draft.endTime && draft.endTime !== span.endTime)) return;
    const {length,...times} = span;
    return {...times,continuationId:pending.id};
  }
  if (context.confirmationCandidates?.length || context.pendingCombinedOperations?.length || context.calendarInspection ||
      context.state?.active_todo || context.state?.pending_clarification || context.state?.pending_resolution ||
      context.state?.pending_plan || context.state?.pending_image_draft || context.state?.turn_receipts?.some(item=>item.status !== 'complete')) return;
  const body = clockText.replace(createAtHead,'').replace(createAtEnd,'');
  const day = explicitDay.exec(body);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/u.test(context.currentDate)) return;
  const relative = day[1];
  const offset = relative === '后天' ? 2 : relative.startsWith('明') ? 1 : 0;
  const date = new Date(Date.parse(context.currentDate) + offset * 86400000).toISOString().slice(0,10);
  const span = readFixedSpan(body.slice(day[0].length),clockText,assumedDayPeriod[relative],assumedDayPeriod[relative] && relative,hasEvidence);
  if (!span || draft.date !== date || !upcomingClock(date,span.startTime,context) ||
      action.missing.includes('endTime') && !span.endTime) return;
  const detail = body.slice(day[0].length + span.length).replace(/^[,，:：]+|[。.!！]+$/gu,'');
  if (!detail || /[,，。]/u.test(detail) || extraTime.test(detail) || unsafeRemainder.test(detail)) return;
  if (!draft.title || Object.keys(draft).some(key => !['title','date','location','notes','preferredWindow',
    'unqualifiedStartTime','startTimeEvidence','startTime','endTime'].includes(key)) ||
    !['title','location','notes'].every(key => draft[key] === undefined || typeof draft[key] === 'string' &&
      !!draft[key].trim() && detail.includes(draft[key].normalize('NFKC').replace(/\s+/gu,''))) ||
    /^(?:在|就在)/u.test(detail) && !draft.location ||
    (draft.startTime && draft.startTime !== span.startTime) || (draft.endTime && draft.endTime !== span.endTime)) return;
  const {length,...times} = span;
  return {title:draft.title,date,...times,...(draft.location && {location:draft.location}),...(draft.notes && {notes:draft.notes})};
}
