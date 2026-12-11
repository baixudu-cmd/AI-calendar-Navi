// 旧adapter没有完整性字段时沿用既有成功合同，明确partial或complete:false时拒绝。
export function hasCompleteCalendarList(result) {
    if (!result || typeof result !== 'object')
        return false;
    const value = result;
    return value.ok === true && Array.isArray(value.data) && value.partial !== true && value.complete !== false;
}
