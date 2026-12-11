// 追问模式区分主动补问、暂存等待和查看草案；它只影响对话，不能授予写入权限。
export type ClarificationMode = 'ask' | 'hold' | 'review';

// 仅接受封闭枚举，旧记录没有模式时沿用原追问行为。
export function validClarificationMode(value: unknown): value is ClarificationMode {
  return value === 'ask' || value === 'hold' || value === 'review';
}
