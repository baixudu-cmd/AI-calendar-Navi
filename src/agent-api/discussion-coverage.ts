// 对话补查仅扩展本次可验证的日期范围。
import type { EventQuery } from '../contract/index.js';
import type { ConversationQueryRecord } from '../state/conversation.js';
import { DIALOGUE_LIMITS } from '../dialogue/budget.js';
import { localToday } from '../reply/event-format.js';
type PreviousDiscussion = { time?: string; text: string; queries?: readonly ConversationQueryRecord[] };

const dayMs = 86_400_000;
const maxFollowupAge = 24 * 60 * 60 * 1000;
const nextSearch = /再查|继续查|往后查|查查别的日期|查其他日期|\b(?:look further|keep (?:looking|searching)|(?:look|check|search) (?:again|further|other (?:days|dates)|(?:on|for) other (?:days|dates)))\b/iu;
const unknownDetails = /\b(?:i (?:don['’]t|do not) (?:know|have|remember)|i can['’]t remember|(?:no|any) more information|not sure)\b|不知道|不清楚|不确定|没有更多(?:信息|细节)|记不清|想不起来/iu;
const delegatesLookup = /\b(?:use|check|search|look (?:in|at|up)|look through)\b.{0,40}\b(?:calendar|tools?|schedule)\b|用(?:你(?:的)?|日历)?工具|查(?:一下|一下我(?:的)?)?(?:日历|日程)|帮我找(?:一下|找看)/iu;
const changesSchedule = /\b(?:create|add|cancel|delete|move|reschedule|copy|duplicate|clone|send|invite|remind)\b|新建|追加|取消|删除|改期|挪到|复制|拷贝|发送|邀请|提醒/iu;
const weekReference = /\b(?:this|next|last) week\b|(?:本|这|上|下)周(?![一二三四五六日天末])/iu;
const timeReference = /\b(?:today|tomorrow|yesterday|tonight|now|last|previous|past|earlier|ago|that day|same day|week(?:end)?|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec|morning|afternoon|evening|noon|midnight|(?:\d+|one|two|three|four|five|six|seven|a|an|few)\s*(?:hours?|days?|weeks?|months?)|\d{1,4}[-/.]\d{1,2}|\d{1,2}(?::\d{2}|\s*[ap]m\b|st\b|nd\b|rd\b|th\b))\b|今[天早晚晨日]|明[天早晚日]|昨天|前天|后天|当天|那天|同一天|现在|刚才|之前|下午|上午|晚上|凌晨|早上|中午|傍晚|周末|[下上本这每]周|星期|礼拜|[一二三四五六七八九十\d]+[月号日点]|[一二三四五六七八九十\d]+(?:天|小时)(?:内|后|前)/iu;
// 把缺少信息并交由助手查找，视作同一只读话题中的补查指示。
export function requestsDiscussionLookup(text: string) {
    return !changesSchedule.test(text) && (nextSearch.test(text) || unknownDetails.test(text) && delegatesLookup.test(text));
}
// 日期处理层与直接查询共用原话时间范围判断。
export function hasDiscussionTimeReference(text: string) { return timeReference.test(text); }
// 查询合同已归一化日期。用固定日刻度比较覆盖范围，不依赖运行机器的时区。
function bounds(query: EventQuery): [number, number] {
    const { startDate, endDate } = 'date' in query ? { startDate: query.date, endDate: query.date } : query.range;
    return [Date.parse(startDate + 'T00:00:00Z'), Date.parse(endDate + 'T00:00:00Z')];
}
// 用户本轮与前轮都没限定日期、且明确要继续查时，从已查窗口结束的次日开始。
export function nextDiscussionWindow(query: EventQuery | undefined, previous: PreviousDiscussion | undefined, text: string, now: string | undefined, timezone?: string): EventQuery | undefined {
    if (!query || !now || !previous?.time || !requestsDiscussionLookup(text) || timeReference.test(text) || timeReference.test(previous.text))
        return;
    const age = Date.parse(now) - Date.parse(previous.time);
    if (!(age >= 0 && age < maxFollowupAge))
        return;
    const [start, end] = bounds(query);
    const known = previous.queries?.findLast(read => {
        const [first, last] = bounds(read.query);
        return read.purpose === 'answer' && read.ok && read.complete && !read.beforeWrite && first === start && last === end;
    });
    const today = localToday(now, timezone);
    if (!known || !today)
        return;
    const [first, last] = bounds(known.query);
    const next = last + dayMs;
    const limit = Math.min(last + 7 * dayMs, first + (DIALOGUE_LIMITS.maxReviewDays - 1) * dayMs);
    if (!(next >= Date.parse(today + 'T00:00:00Z') && next <= limit))
        return;
    const date = (value: number) => new Date(value).toISOString().slice(0, 10);
    return { range: { startDate: date(next), endDate: date(limit) } };
}
// 周范围以用户说话时所在的本地周为准；同时有其他时间限制时以原查询为界。
function limitForText(text: string, initial: EventQuery, now: string | undefined, timezone?: string): [number, number] | undefined {
    if (!timeReference.test(text))
        return;
    const week = text.match(weekReference)?.[0];
    const today = now && localToday(now, timezone);
    if (!week || !today || timeReference.test(text.replace(week, '')))
        return bounds(initial);
    const day = new Date(today + 'T00:00:00Z');
    const offset = /^(?:next|下)/iu.test(week) ? 7 : /^(?:last|上)/iu.test(week) ? -7 : 0;
    const first = day.getTime() + (offset - (day.getUTCDay() + 6) % 7) * dayMs;
    return [first, first + 6 * dayMs];
}
// 只给只读问答增加一段未查过的日期；原话有时间限制时不能扩大。
export function canSupplementDiscussion(query: EventQuery, initial: EventQuery | undefined, reads: readonly ConversationQueryRecord[], text: string, previous: PreviousDiscussion | undefined, now: string | undefined, timezone?: string) {
    const [start, end] = bounds(query);
    if (initial) {
        const current = limitForText(text, initial, now, timezone);
        const earlier = previous && limitForText(previous.text, initial, previous.time, timezone);
        if ([current, earlier].some(scope => scope && (start < scope[0] || end > scope[1])))
            return false;
    }
    const covered = reads.filter(read => read.purpose === 'answer' && read.ok && read.complete && !read.beforeWrite).map(read => bounds(read.query));
    if (Math.max(end, ...covered.map(span => span[1])) - Math.min(start, ...covered.map(span => span[0])) >= DIALOGUE_LIMITS.maxReviewDays * dayMs)
        return false;
    for (let left = start; left <= end; left += dayMs)
        if (!covered.some(([first, last]) => first <= left && last >= left))
            return true;
    return false;
}
