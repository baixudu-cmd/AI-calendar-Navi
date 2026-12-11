// 改期工具暂时无法验证时长排序时，要求用户指出实际场次，再交回正常执行流程。
const NEEDS_TARGET = 'update_compare_needs_target';
const holdMs = 20 * 60 * 1000;
const quotes = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]+'/gu;
const durationComparison = /\b(?:longest|shortest)(?:\s+[\p{L}-]+){0,4}\s+(?:calendar entry|event|meeting|appointment|session)\b|(?:最长|最短)(?:时[间长])?(?:的)?(?:一[场次项]|那[场次项]|这[场次项])?(?:日程|会议|会|约会|活动|安排)/iu;
const declinesSelection = /\b(?:not|never|don['’]t|do not|hold off|which one)\b|先别|先不|不要|不确定|哪一场|哪场|如果|除非/iu;
// 比较限定须来自用户原话，模型猜出的标题和时间都不能代替原场次证明。
export function comparisonNeedsTarget(text: string, candidate: string | undefined, previous: { actionType: string; time?: string } | undefined, now?: string): boolean {
    const normalized = text.normalize('NFKC');
    if (durationComparison.test(normalized.replace(quotes, ' ')))
        return true;
    if (previous?.actionType !== NEEDS_TARGET)
        return false;
    const age = now && previous.time ? Date.parse(now) - Date.parse(previous.time) : 0;
    if (age < 0 || age > holdMs)
        return false;
    const fold = (input: string) => input.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
    const target = candidate && fold(candidate);
    if (!target || /^(?:event|meeting|appointment|session|会议|活动|安排|日程|那场会)$/iu.test(target) || declinesSelection.test(normalized.replace(quotes, ' ')))
        return true;
    const source = fold(normalized);
    const at = source.indexOf(target);
    if (at < 0)
        return true;
    const word = /[a-z\d]/iu;
    return word.test(source[at - 1] || '') || word.test(source[at + target.length] || '');
}
export const UPDATE_COMPARISON_TARGET_REQUIRED = NEEDS_TARGET;
