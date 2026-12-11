// 按业务时区读取复制指令的单日，不接受混合日期或矛盾的星期。
import { calendarDayInterval } from '../calendar/time-interval.js';

export type CopyClock = { now?: string; timezone?: string };

const days = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const weekdays = days.join('|');
const weekdayDate = new RegExp(`^(?:(this|next|last)\\s+)?(${weekdays})$`);
const datedWeekday = new RegExp(`^(${weekdays})\\s+(.+)$`);
const monthWord = months.map(month=>`${month.slice(0,3)}(?:${month.slice(3)})?`).join('|');
const monthFirst = new RegExp(`^(${monthWord})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?$`);
const dayFirst = new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthWord})(?:,?\\s+(\\d{4}))?$`);

// 只用本地日历刻度做整日运算，避开夏令时的小时变化。
export function copyDayOffset(date: string, delta = 0) {
    const first = calendarDayInterval(date);
    if (!first) return;
    return new Date((first.startMinute + delta * 1440) * 60_000).toISOString().slice(0,10);
}

// 返回当前时区里的日、钟点，供截止时间和目标周共同使用。
export function copyLocalClock({now, timezone}: CopyClock) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA',{timeZone:timezone || 'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
            hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(now ?? ''));
        const field = (key: Intl.DateTimeFormatPartTypes) => parts.find(part=>part.type===key)?.value;
        return {date:`${field('year')}-${field('month')}-${field('day')}`,time:`${field('hour')}:${field('minute')}:${field('second')}`};
    } catch { return undefined; }
}

// 星期索引用周一为零，未限定的目标星期向后取最近同一天。
export function copyWeekday(date: string) { return (new Date(date+'T00:00:00Z').getUTCDay()+6)%7; }

function absoluteCopyDate(text: string, year: string) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return copyDayOffset(text);
    const chinese = /^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]$/u.exec(text);
    let fields: Array<string | number | undefined> | undefined = chinese?.slice(1);
    if (!fields) {
        const m = monthFirst.exec(text), d = !m && dayFirst.exec(text);
        if (!m && !d) return undefined;
        const match = m ?? (d || undefined);
        if (!match) return;
        const month = match[m ? 1 : 2];
        fields = [match[3], months.findIndex(name => name.startsWith(month)) + 1, match[m ? 2 : 1]];
    }
    const [y,m,d] = fields;
    return copyDayOffset(`${y || year}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`);
}

// 只解释完整单日，若原话同时指定日期和星期，两者必须相符。
export function readCopyDate(text: string, clock: CopyClock): string | undefined {
    const today = copyLocalClock(clock)?.date;
    if (!today) return undefined;
    const offsets: Readonly<Record<string, number>> = {today:0,tomorrow:1,yesterday:-1,今天:0,明天:1,后天:2,昨天:-1};
    if (Object.hasOwn(offsets,text)) return copyDayOffset(today,offsets[text]);
    const en = weekdayDate.exec(text), cn = /^(下下|本|这|下|上)?(?:周|星期|礼拜)([一二三四五六日天])$/u.exec(text);
    const weekMatch = en ?? cn;
    if (weekMatch) {
        const target = en ? days.indexOf(weekMatch[2]) : '一二三四五六日'.indexOf(weekMatch[2].replace('天','日'));
        const week = weekMatch[1], delta = target - copyWeekday(today);
        const weeks: Readonly<Record<string, number>> = {this:0,next:1,last:-1,本:0,这:0,下:1,下下:2,上:-1};
        return copyDayOffset(today,week ? delta+7*weeks[week] : (delta+7)%7);
    }
    const compound = datedWeekday.exec(text);
    const date = absoluteCopyDate(compound?.[2] || text,today.slice(0,4));
    return date && (!compound || copyWeekday(date)===days.indexOf(compound[1])) ? date : undefined;
}
