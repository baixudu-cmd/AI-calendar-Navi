// 仅接受封闭枚举，旧记录没有模式时沿用原追问行为。
export function validClarificationMode(value) {
    return value === 'ask' || value === 'hold' || value === 'review';
}
