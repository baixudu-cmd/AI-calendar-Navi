import { hasStartTimeEvidence } from '../tool-contract/time-evidence.js';
import { ownClockEvidence } from '../contract/clock-evidence-span.js';
// 时段词只用于时间证据核对，不判断用户要创建、查询或修改什么。
const PERIODS = /凌晨|午夜|深夜|夜里|清晨|早晨|上午|早上|明早|下午|中午|傍晚|晚上|夜晚/g;
// 仅标准化空白与全角符号，不能改变钟点或分钟。
function normalized(value) { return value.normalize('NFKC').replace(/\s+/g, ''); }
// 当前只允许一个钟点或一组直接相连的起止，不能借另一事项的钟点。
function currentClocks(text) {
    const value = normalized(text), pattern = /(?:周|星期|礼拜)[一二三四五六日天]|((?:\d{1,2}|[零一二两三四五六七八九十]{1,3})(?::\d{2}|点(?:半|一刻|三刻|(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})分?)?))/g;
    const matches = [...value.matchAll(pattern)].filter(match => match[1]);
    if (matches.length < 1 || matches.length > 2)
        throw Error('本轮包含多个事项的钟点，请分别说明完整时刻。');
    if (matches.length === 2) {
        const between = value.slice(matches[0].index + matches[0][0].length, matches[1].index);
        if (!/^(?:到|至|[-—–~～])$/.test(between))
            throw Error('本轮的两个钟点没有明确起止关系，请分别说明完整时刻。');
    }
    return matches.map(match => match[1]);
}
// 先证明本轮自己的小时分钟，再验证选定时段的24小时换算。
function verifiedClock(time, evidence, currentText, period) {
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
        return false;
    const hour = Number(time.slice(0, 2)), bare = String(hour > 12 ? hour - 12 : hour).padStart(2, '0') + time.slice(2);
    if (!hasStartTimeEvidence({ startTime: bare, startTimeEvidence: evidence }, currentText, { allowAmbiguousPeriod: true }) && !hasStartTimeEvidence({ startTime: time, startTimeEvidence: evidence }, currentText, { allowAmbiguousPeriod: true }))
        return false;
    return hasStartTimeEvidence({ startTime: time, startTimeEvidence: period + '\n' + evidence }, period + '\n' + evidence);
}
// 引用必须来自最近一轮完整单日查询；输出只有服务端核验后的时段和本轮时间依据。
export function preparePeriodContext(args, request) {
    const id = args.periodContextId, turns = request.state.conversation_context?.turns || [], turn = turns.at(-1);
    if (typeof id !== 'string' || !id || id.length > 200 || !turn || turn.id !== id || turn.status !== 'complete')
        throw Error('时段引用不是最近一轮有效查询，请说明完整时刻。');
    const periods = [...turn.text.matchAll(PERIODS)].map(match => match[0]);
    if (periods.length !== 1)
        throw Error('上一轮没有唯一明确时段，请说明上午或下午。');
    const period = periods[0], canonical = /下午/.test(period) ? '下午' : /傍晚|晚上|夜晚/.test(period) ? '晚上' : /凌晨|午夜|深夜|夜里/.test(period) ? '凌晨' : /中午/.test(period) ? '中午' : '上午';
    const date = args.date, queries = (turn.queries || []).filter(query => query.purpose === 'answer');
    if (typeof date !== 'string' || !queries.length || queries.some(query => !query.ok || !query.complete || query.source !== 'calendar' || ('date' in query.query ? query.query.date !== date : query.query.range.startDate !== date || query.query.range.endDate !== date)))
        throw Error('上轮查询日期与本次事项不一致，请说明日期和完整时刻。');
    if (PERIODS.test(request.text)) {
        PERIODS.lastIndex = 0;
        throw Error('本轮已有明确时段，请直接引用本轮原文。');
    }
    PERIODS.lastIndex = 0;
    const clocks = currentClocks(request.text), evidence = ownClockEvidence(args.startTimeEvidence, request.text, clocks[0]);
    if (!verifiedClock(args.startTime, evidence, request.text, canonical))
        throw Error('本次开始时刻与自己的钟点依据或上轮时段不一致。');
    if (args.endDate !== undefined && args.endDate !== date)
        throw Error('跨日事项需要明确完整的起止时刻。');
    if (clocks.length === 2 && args.endTime !== undefined && !verifiedClock(args.endTime, clocks[1], request.text, canonical))
        throw Error('本次结束时刻与本轮起止依据不一致。');
    const joined = canonical + '\n' + evidence, result = { ...args, startTimeEvidence: joined };
    delete result.periodContextId;
    return { arguments: result, sourceText: joined + '；\n' + request.text, timeEvidence: joined };
}
