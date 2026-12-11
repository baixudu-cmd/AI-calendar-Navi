const actionRemainders = new WeakMap();
export const EXTERNAL_COMMUNICATION_REMAINDER = '我没有代你联系对方，这部分需要你自行处理。';
// 顶层字段最多一个严格枚举，不能夹带对象、自由文本或其他业务指令。
export function validScopeRemainder(value) {
    return value === undefined || Array.isArray(value) && value.length <= 1 && value.every(item => item === 'external_communication');
}
// 仅收集已经通过工具校验的本轮标记；组合步骤只合并类型，不复制任何参数。
export function scopeRemaindersFromTool(value) {
    if (!record(value))
        return [];
    const output = value.scopeRemainder?.includes?.('external_communication') ? ['external_communication'] : [];
    if (value.toolName === 'assistant.compose_turn' && record(value.arguments) && Array.isArray(value.arguments.steps))
        for (const step of value.arguments.steps)
            output.push(...scopeRemaindersFromTool(step));
    return [...new Set(output)];
}
// 动作元数据只存在于内存中，不进入日历参数、动作JSON或持久化授权合同。
export function attachScopeRemainders(action, items) { if (items.length)
    actionRemainders.set(action, [...new Set(items)]); }
// 包装本轮决策，避免合同层重建动作时丢掉已经校验的说明类型。
export function observeScopeRemainders(client) {
    const items = new Set();
    return { client: { ...client, async decide(request) { const action = await client.decide(request); if (record(action) && action.type !== 'scope_decline')
                for (const item of actionRemainders.get(action) || [])
                    items.add(item); return action; } }, items: () => [...items] };
}
// 说明在所有真实业务回执整理后追加，失败与部分完成也保留，重复标记只显示一次。
export function appendScopeRemainders(reply, items) {
    return items.includes('external_communication') && !reply.includes(EXTERNAL_COMMUNICATION_REMAINDER) ? reply + '\n' + EXTERNAL_COMMUNICATION_REMAINDER : reply;
}
// 普通对象才可能携带工具外形。
function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
