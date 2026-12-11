// 核对是否明确选中了当前排期方案。
import type { PendingScheduleState } from '../state/index.js';
import { hasStartTimeEvidence } from "../tool-contract/time-evidence.js";
const numberWords: Readonly<Partial<Record<string, number>>> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5 };
const optionRef = /第\s*([1-5一二两三四五])\s*(?:个|项|档|套|号|种)/g;
const chosenOrdinal = /^(?:(?:好|行|嗯)\s*)?(?:那就|我就选|我选|选|就选|就用|就按|就|用|按|要|定)?\s*第\s*[1-5一二两三四五]\s*(?:个|项|档|套|号|种)(?:方案)?(?:来|就好|可以|吧|就行了?|定了)?[。！!\s]*$/;
const clockRef = /(?:凌晨|清晨|上午|早上|中午|下午|傍晚|晚上)?\s*(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})(?::\d{2}|点(?:半|一刻|三刻|[零一二两三四五六七八九十\d]{1,3}分?)?)/g;
// 问句、转述和仍在比较的表达不能提交日历。
export function canAcceptScheduleChoice(source: string) {
    return !/[?？“”「」]/.test(source) &&
        !/^(?:如果|假如|要是|先看看|先别|等等|不着急|别急)|(?:不选|不要|不行|不想|别选|别记|别排|先不|能不能|可以吗|行吗|怎么样|如何|还在考虑|几点开始|什么时候|有没有)|吗[。\s]*$/.test(source);
}

// 单一空档建议可以直接答应。把明确给出的另一个钟点交回原有待补事项。
export function canAcceptSuggestedSlot(source: string, pending: PendingScheduleState): boolean {
  if (!canAcceptScheduleChoice(source)) return false;
  const reply = source.normalize('NFKC').trim().toLowerCase().replace(/[。.!！\s]+$/u, '');
  const confirmations = ['行', '好', '好的', '可以', '可以的', '对', '对的', '就这样', '行啊', '好啊',
    '好呀', '确认', '确认安排', '定了', '就这么定', '就按你说的', '就按你说的时间', '就按你说的时间排吧', 'ok', 'yes'];
  return confirmations.includes(reply) || resolveScheduleOption(source, pending) === 1;
}
// 取消要有本轮操作意图，暂缓比较不消费待选方案。
export function canCancelScheduleChoice(source: string) {
    const text = source.normalize("NFKC").trim();
    return !/[?？“”「」]/.test(text) &&
        !/^(?:如果|假如|要是)|(?:别取消|不取消|不要取消)/.test(text) &&
        /(?:取消|算了|不用排了|不安排了|不排了|不用了)/.test(text);
}
// 用户追加的钟点必须出现在本轮；不能让模型把选择命令悄悄变成改期。
export function supportsScheduleTimeChange(time: string, source: string) {
    const text = source.normalize("NFKC");
    return [...text.matchAll(clockRef)].some(match => hasStartTimeEvidence({ startTime: time, startTimeEvidence: match[0].trim() }, text));
}
// 只有原话能唯一指向一个方案时才返回编号，同一钟点的多个方案仍需用编号选择。
export function resolveScheduleOption(source: string, pending: PendingScheduleState): number | undefined {
    const text = source.normalize("NFKC").trim();
    if (!canAcceptScheduleChoice(text))
        return;
    const references = [...text.matchAll(optionRef)].map(match => numberWords[match[1]] ?? Number(match[1]));
    const numbered = /^(?:(?:好|行|嗯)[，,\s]*)?(?:我?选|就用|就按|用|要|按)?\s*(?:方案\s*)?([1-5一二两三四五])\s*(?:号|方案)?[吧。！!\s]*$/.exec(text);
    if (numbered)
        references.push(numberWords[numbered[1]] ?? Number(numbered[1]));
    if (new Set(references).size > 1 || /(?:或者|还是|二选一|任选)/.test(text))
        return;
    if (references.length && (numbered || text.split(/[，,。；;！!]/).some(clause => chosenOrdinal.test(clause.trim()))))
        return references[0];
    const prefix = /^(?:(?:好|行|嗯)[，,\s]*)?(?:我?选|就(?:用|按|定)?|按|用|要|定在)?\s*/.exec(text)?.[0] ?? '';
    const choice = text.slice(prefix.length);
    const byOrder = /^(前|后)(?:面)?(?:一|那)个[吧。！!\s]*$/.exec(choice);
    if (byOrder && pending.options.length === 2)
        return pending.options[byOrder[1] === "前" ? 0 : 1].optionNumber;
    const byTime = /^(早|晚)一点的(?:那个)?[吧。！!\s]*$|^(?:较|更)?(早|晚)的(?:那个)?[吧。！!\s]*$/.exec(choice);
    if (byTime && pending.options.length === 2) {
        const [first, second] = pending.options.map(option => option.items[0]).map(item => item && item.date + " " + item.startTime);
        if (!first || !second || first === second)
            return;
        const index = (byTime[1] ?? byTime[2]) === "早" ? (first < second ? 0 : 1) : (first > second ? 0 : 1);
        return pending.options[index].optionNumber;
    }
    const clocks = [...choice.matchAll(clockRef)];
    if (clocks.length !== 1 || clocks[0].index !== 0 || !/^(?:的?那个|那档|那一档|开始)?[吧。！!\s]*$/.test(choice.slice(clocks[0][0].length)))
        return;
    const literal = clocks[0][0].trim();
    const matches = pending.options.filter(option => option.items[0] && hasStartTimeEvidence({
        startTime: option.items[0].startTime,
        startTimeEvidence: literal,
    }, text));
    return matches.length === 1 ? matches[0].optionNumber : undefined;
}
