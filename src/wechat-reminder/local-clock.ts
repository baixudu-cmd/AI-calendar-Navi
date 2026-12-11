// 提醒以日历使用的时区换算时刻，旧任务沿用上海时间。
const DEFAULT_TIMEZONE = "Asia/Shanghai";
// 从一个实际时间点读取本地日期或完整墙钟。
function localParts(timestamp: number, timezone: string, includeTime: boolean) {
    const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
        ...(includeTime ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" } : {}),
    });
    return Object.fromEntries(formatter.formatToParts(timestamp).map(part => [part.type, part.value]));
}
// 重复提醒用日历时区确定滚动窗口的开始日期。
export function reminderLocalDate(timestamp: number, timezone = DEFAULT_TIMEZONE) {
    const { year, month, day } = localParts(timestamp, timezone, false);
    return [year.padStart(4, "0"), month, day].join("-");
}
// 夏令时切换使时刻重复或消失时，避免猜测哪一刻实际发生。
export function reminderStartAt(start: string, timezone = DEFAULT_TIMEZONE) {
    const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::(\d{2}))?$/.exec(start);
    if (!match)
        return Number.NaN;
    const wall = `${match[1]}T${match[2]}:${match[3] || "00"}`;
    if (timezone === DEFAULT_TIMEZONE)
        return Date.parse(wall + "+08:00");
    const apparent = Date.parse(wall + "Z");
    if (!Number.isFinite(apparent))
        return Number.NaN;
    const wallAt = (timestamp: number) => {
        const { year, month, day, hour, minute, second } = localParts(timestamp, timezone, true);
        return Date.parse(`${year.padStart(4, "0")}-${month}-${day}T${hour}:${minute}:${second}Z`);
    };
    const offsets = new Set([-36, 0, 36].map(hours => {
        const probe = apparent + hours * 3_600_000;
        return wallAt(probe) - probe;
    }));
    const matches = [...offsets].map(offset => apparent - offset).filter(time => wallAt(time) === apparent);
    return matches.length === 1 ? matches[0] : Number.NaN;
}
// 已登记任务包含触发的绝对时刻，通过提前量即可还原日程开始时刻。
export function reminderJobStartAt(job: { dueAt: string; leadMinutes: number }): number {
    return Date.parse(job.dueAt) + job.leadMinutes * 60_000;
}
