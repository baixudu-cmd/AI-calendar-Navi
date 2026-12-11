// 未说明时段的 1 至 5 点默认按下午理解，管理员可通过环境变量调整。
function configuredPolicy(raw) {
    const defaults = { ambiguousEarlyHours: [], colloquialAfternoonHours: [1, 2, 3, 4, 5], explicit24HourLeadingZero: true };
    const value = raw ? JSON.parse(raw) : defaults;
    const validHours = hours => Array.isArray(hours) && hours.length <= 12 && new Set(hours).size === hours.length && hours.every(n => Number.isInteger(n) && n >= 1 && n <= 12);
    if (!value || !validHours(value.ambiguousEarlyHours) || !validHours(value.colloquialAfternoonHours) || typeof value.explicit24HourLeadingZero !== 'boolean' || value.ambiguousEarlyHours.some(n => value.colloquialAfternoonHours.includes(n))) throw Error('NAVI_CLOCK_POLICY 的口语钟点设置无效');
    return Object.freeze({ ambiguousEarlyHours: Object.freeze([...value.ambiguousEarlyHours]), colloquialAfternoonHours: Object.freeze([...value.colloquialAfternoonHours]), explicit24HourLeadingZero: value.explicit24HourLeadingZero });
}
export const CLOCK_INTERPRETATION_POLICY = configuredPolicy(process.env.NAVI_CLOCK_POLICY);
