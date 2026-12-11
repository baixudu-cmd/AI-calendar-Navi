// 日历只读查询从真实日期、已知时段和实际标题提取结果。
import type { FeishuCalendarEvent } from '../calendar/feishu/types.js';
import type { EventQuery } from '../contract/index.js';
import { calendarEventInterval, calendarIntervalsOverlap } from '../calendar/time-interval.js';
import { DIALOGUE_LIMITS } from '../dialogue/budget.js';
import { localToday } from '../reply/event-format.js';
import { hasDiscussionTimeReference } from './discussion-coverage.js';
export type DirectCalendarRead = {
    query: EventQuery;
    kind: 'localDay' | 'appointment' | 'next' | 'named' | 'relatedDay';
    startMinute: number;
    excludePast: boolean;
    subject?: string[];
    window?: { startMinute: number; endMinute: number; label: string };
};

const quoted = /“[^”]*”|「[^」]*」|"[^"\n]*"/gu;
const mutation = /\b(?:create|add|cancel|delete|remove|move|reschedule|copy|duplicate|clone|invite|email|send|message|remind|set a reminder)\b|新建|添加|取消|删掉|删除|改期|挪到|移到|复制|拷贝|发(?:微信|邮件|消息)|提醒/iu;
const nextEvent = /\b(?:next|upcoming)\s+(?:[\p{L}\p{N}'’.-]+\s+){0,8}(?:meeting|appointment|session|stand[- ]?up|visit|class|call|event|briefing|review)\b|下(?:一|个)?[场次个](?:.{0,30})(?:会|安排|活动|课|预约|面试|日程)/iu;
const nextQuestion = /^(?:(?:please |can you tell me )?(?:when|(?:at )?what time|what date|how (?:far away|long until)|where)\b|(?:请问|帮我查(?:一下)?|我|我们|下|接下来).*(?:哪天|什么时候|几点|还有多久|在哪|哪里|地点))/iu;
const clinical = /\b(?:dr\.?\s+[\p{L}][\p{L}'’-]+|doctor(?:['’]s)?|dentist(?:['’]s)?|clinic|check[- ]?up|dental|medical|physio(?:therapy)?)\b|医生|牙医|复诊|体检|诊所|就诊|看诊|门诊/iu;
const locationQuestion = /^(?:(?:please |(?:can|could|would) you )?(?:where\b|what(?:['’]s| is)\b.{0,90}\b(?:address|location)\b|(?:give|tell|show|find)\b.{0,100}\b(?:address|location)\b)|(?:请问|帮我|我|医生|牙医|复诊|体检|门诊).*(?:在哪|哪里|地点|地址))/iu;
const windowToken = /\b(?:this week|next week|today|tomorrow)\b|(?:本周|这周|下周)(?![一二三四五六日天末])|今天|明天/iu;
const namedIntroductions = /^(?:(?:where|when|what time|how long)(?:['’]s|\s+(?:is|does))|(?:where|when)\s+(?:am i|are we|do i|do we)\s+(?:go(?:ing)?|meet(?:ing)?|head(?:ing)?)\s+for|what(?:['’]s| is) the (?:address|location) (?:of|for))\s+(?:the|my|our|this|that)\s+([^?？]+)[?？.]?$/iu;
const relativeAgendaQuestion = /^(?:what(?: else)?\s+(?:do (?:i|we) (?:have|need) to (?:do|finish|handle)|is (?:on|in) (?:my|our|the) (?:schedule|calendar)|(?:have|did) (?:i|we) (?:got|scheduled|planned))\s+(?:on\s+)?the (?:first|last|opening|final) day\s+(?:of\b|that\b|when\b|(?:i|we)\b)|(?=[^?？]{0,100}(?:第一天|最后一天|当天))[^?？]{0,100}(?:还有什么安排|还排了什么|还要做什么|还有哪些日程|有什么日程))/iu;
const genericWords = new Set(['my', 'the', 'a', 'an', 'our', 'in', 'on', 'at', 'for', 'from', 'with', 'calendar', 'does', 'start', 'begin', 'take', 'place']);
const genericAgendaWords = new Set(['event', 'meeting', 'appointment', 'session', 'activity', 'calendar']);
const unspecifiedPeople = /^(?:(?:when|what time|where)\s+(?:(?:am i|are we)\s+meet(?:ing)?|(?:do i|do we)\s+meet)(?:\s+with)?\s+(?:them|everyone|the (?:group|team|guys|girls|others))\s*[?？.]?|(?:我|我们)?(?:什么时候|几点|在哪里|在哪)(?:跟|和|与)(?:他们|她们|大家)(?:见面|碰头|开会)[?？。]?)$/iu;
const agendaNoun = /\b(?:event|meeting|appointment|session|class|review|visit|workshop|panel|seminar|(?:stand[- ]?up)|briefing|call|breakfast|brunch|lunch|dinner|hike|run|concert)\b|会议|预约|日程|活动|上课|复盘/iu;
// 单日口语只换算本地日期，日内活动由读到的真实时间和上下文判断。
const spokenDay = /\b(?:today|tonight|tomorrow|yesterday|this (?:morning|afternoon|evening))(?: (?:morning|afternoon|evening|night))?\b|(?:今天|明天|昨天|后天|前天)(?:的?(?:早上|上午|中午|下午|晚上|凌晨|傍晚))?|今[早午晚晨]|明[早午晚晨]|昨[早午晚晨]/iu;
// 沿用日程的早、午、晚边界。时间刻度跟日历适配器返回的用户本地日期一致。
const dayParts = [
    { pattern: /\bmorning\b|[今明昨][早晨]|早上|上午/u, start: 0, end: 12 * 60, label: '上午' },
    { pattern: /\bafternoon\b|[今明昨]午|下午/u, start: 12 * 60, end: 18 * 60, label: '下午' },
    { pattern: /\b(?:tonight|evening|night)\b|[今明昨]晚|晚上|傍晚/u, start: 18 * 60, end: 24 * 60, label: '晚上' },
];
const questionCourtesy = /^(?:please\s+)?(?:(?:can|could|would) you\s+(?:please\s+)?(?:tell me\s+|check\s+)?|tell me\s+|check\s+)?/iu;
const questionLead = /^(?:what|which|when|where|how (?:long|many)|do|am|are|is)\b/iu;
const calendarField = /^(?:when|where|what (?:time|date)|how long)\b/iu;
const agendaOwnership = /\b(?:my|our)\s+(?:calendar|agenda|schedule)\b|\b(?:am i|are we)\s+(?:free|busy|available|doing)\b|\b(?:do i|do we)\s+have\s+(?:(?:a|an|any|anything)\s+)?(?:anything|plans?|appointments?|meetings?|events?|scheduled|booked)\b/iu;
const personalActivity = /\b(?:am i|are we|are [\p{L}\p{M}'’.-]+(?:\s+[\p{L}\p{M}'’.-]+){0,3} and i)\s+(?:seeing|watching|attending|visiting|meeting|eating|having|taking|catching|flying|heading|going|scheduled|booked|getting together)\b/iu;
const namedPersonalEvent = /\b(?:my|our)\s+(?:[\p{L}\p{M}'’.-]+\s+){0,3}(?:flight|train|trip|reservation|dinner|lunch|breakfast|concert|meeting|appointment|session|class|event|workshop|call)\b/iu;
const chineseScheduleQuestion = /(?:什么|啥|哪(?:些|儿|里|[场部项个一天])|几点|几时|多久|有没有|有没|是否|吗|是几点|要不要|有空|空不空|忙不忙)/u;
const chineseCalendar = /日历|日程|排了|安排|约(?:好|了|见|的)|开会|会议|预约|航班|火车|上课/u;
const chinesePersonalActivity = /(?:我(?:们)?|和|跟|与).{0,55}(?:参加|看|听|见|碰头|开|吃|坐|飞|出发|去|赶)|(?:几点|几时|哪儿|哪里)(?:见面|开会|吃饭|出发|上课)/u;
const externalTopic = /\b(?:recommend(?:ations?)?|weather|traffic|showtimes|opening hours|box office|credentials?|passwords?|ssh|api keys?|access tokens?|passport number)\b|推荐|天气|路况|上映|营业时间|多少钱|怎么买|登录密码|密钥|口令|服务器日志|服务器配置|模型配置/iu;
const extraAction = /(?:\b(?:and|also|then)\b|[,，])\s*(?:(?:then|also|please)\s+)*(?:(?:can|could|would) you\s+)?(?:text|contact|notify|call|tell|reply|forward|book|reserve|schedule|arrange|let)\b|(?:[，,]|并且?|顺便|同时|另外|然后|也请|再帮我)\s*(?:请|帮我|给我|再|顺便)?\s*(?:联系|通知|告诉|发(?:短信|消息|微信|邮件)|跟.{1,12}说|给.{1,12}说|打电话|回(?:复|信)|预约|改|加到)/iu;
const dayMs = 86_400_000;
// 日历上刚好只有一场活动，也不能证明代词指的就是那一场。
export function hasUnspecifiedMeetingParty(text: string) {
    return unspecifiedPeople.test(text.normalize('NFKC').trim());
}
// 用原话中的名称核对日历条目，通用语气词不参与匹配。
function titleWords(value: string) {
    return (value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(term => !genericWords.has(term));
}
// 只承接明确询问本人已安排事项的原句。带其他动作、额外日期或泛指时交给原流程。
export function ordinaryCalendarWindow(text: string, now?: string, timezone?: string): DirectCalendarRead | undefined {
    const command = text.normalize('NFKC').trim().replace(quoted, ' ');
    if (!now || mutation.test(command) || extraAction.test(command) || externalTopic.test(command) || /[;；\n]|[?？].*\S/u.test(command))
        return;
    const scope = command.match(spokenDay)?.[0];
    if (!scope)
        return;
    const question = command.replace(scope, '').trim().replace(/^[,，]\s*/u, '').replace(questionCourtesy, '');
    if (hasDiscussionTimeReference(question) || hasUnspecifiedMeetingParty(question))
        return;
    const scheduled = questionLead.test(question) && (agendaOwnership.test(question) || personalActivity.test(question) || calendarField.test(question) && namedPersonalEvent.test(question)) ||
        chineseScheduleQuestion.test(question) && (chineseCalendar.test(question) || chinesePersonalActivity.test(question));
    if (!scheduled)
        return;
    const today = localToday(now, timezone);
    if (!today)
        return;
    const offset = /\btomorrow\b|明/iu.test(scope) ? 1 : /\byesterday\b|昨/iu.test(scope) ? -1 : scope.startsWith('后天') ? 2 : scope.startsWith('前天') ? -2 : 0;
    const midnight = new Date(today + 'T00:00:00Z').getTime() + offset * dayMs;
    const dayStart = midnight / 60_000;
    const part = dayParts.find(item => item.pattern.test(scope.toLowerCase()));
    const window = part && { startMinute: dayStart + part.start, endMinute: dayStart + part.end, label: part.label };
    return { query: { date: new Date(midnight).toISOString().slice(0, 10) }, kind: 'localDay', startMinute: dayStart, excludePast: false, ...(window && { window }) };
}
// 只采用能在用户时区独立核对的时间范围。其他显式日期继续交给通常的模型合同。
export function directCalendarRead(text: string, now?: string, timezone?: string): DirectCalendarRead | undefined {
    const source = text.normalize('NFKC').trim();
    const command = source.replace(quoted, ' ');
    if (!now || !source || mutation.test(command) || extraAction.test(command) || /[;；\n]|[?？].*\S/u.test(command))
        return;
    const scope = command.match(windowToken)?.[0];
    const undated = scope ? command.replace(scope, '') : command;
    if (hasDiscussionTimeReference(undated))
        return;
    const named = namedIntroductions.exec(undated.trim())?.[1];
    const namedSubject = named ? titleWords(named) : [];
    const explicitClinician = /\bdr\.?\s+([\p{L}][\p{L}-]+)/iu.exec(source)?.[1];
    const kind = locationQuestion.test(command) && clinical.test(source) ? 'appointment' :
        nextQuestion.test(command) && nextEvent.test(source) ? 'next' :
            namedSubject.length >= 2 && named && agendaNoun.test(named) ? 'named' :
                relativeAgendaQuestion.test(command) ? 'relatedDay' : undefined;
    if (!kind)
        return;
    const subject = kind === 'named' ? namedSubject : kind === 'appointment' && explicitClinician ? titleWords(explicitClinician) : undefined;
    const today = localToday(now, timezone);
    if (!today)
        return;
    const date = new Date(today + 'T00:00:00Z');
    const midnight = date.getTime();
    const format = (value: number) => new Date(value).toISOString().slice(0, 10);
    let start = midnight, end = midnight + (kind === 'relatedDay' ? 6 : DIALOGUE_LIMITS.maxReviewDays - 1) * dayMs;
    if (scope && /week|周/iu.test(scope)) {
        start += ((/next|下/iu.test(scope) ? 7 : 0) - (date.getUTCDay() + 6) % 7) * dayMs;
        end = start + 6 * dayMs;
    }
    else if (scope) {
        if (/tomorrow|明天/iu.test(scope))
            start += dayMs;
        end = start;
    }
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezone || 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(new Date(now));
    const interval = calendarEventInterval({ start: today + ' ' + clock });
    if (!interval)
        return;
    const query = start === end ? { date: format(start) } : { range: { startDate: format(start), endDate: format(end) } };
    return { query, kind, startMinute: interval.startMinute, excludePast: kind === 'next' || !scope && kind !== 'relatedDay', ...(subject && { subject }) };
}
// 保留真实日历条目。预约地点的问法只接受日历中有医疗线索的条目作为证据。
export function directReadMatches(event: FeishuCalendarEvent, read: DirectCalendarRead) {
    const interval = calendarEventInterval(event);
    if (!interval || read.kind === 'appointment' && !clinical.test(event.title))
        return false;
    const subject = read.subject;
    if (subject && !subject.every(word => titleWords(event.title).includes(word)))
        return false;
    if (read.window) {
        // 有开始时间却没有结束时间时，只用已知开始时间证明记录落在这个时段。
        if (!event.end && event.start.length > 10)
            return interval.startMinute >= read.window.startMinute && interval.startMinute < read.window.endMinute;
        return calendarIntervalsOverlap(interval, read.window);
    }
    if (!read.excludePast)
        return true;
    return read.kind === 'next' ? interval.startMinute >= read.startMinute : interval.endMinute > read.startMinute;
}
// 标题逐字不符时只在同一查询范围内找相近的日程，保留标题和日期供用户分辨。
export function directNamedAlternatives(events: readonly FeishuCalendarEvent[], read: DirectCalendarRead) {
    const words = [...new Set(read.subject?.filter(word => word.length >= 3 && !genericAgendaWords.has(word)))];
    if (read.kind !== 'named' || words.length < 2)
        return [];
    const minMatches = Math.max(2, Math.ceil(words.length * 2 / 3));
    return events.filter(event => {
        if (!directReadMatches(event, { ...read, subject: undefined }))
            return false;
        const title = new Set(titleWords(event.title));
        return words.filter(word => title.has(word)).length >= minMatches;
    });
}
