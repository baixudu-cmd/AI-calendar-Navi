// 核对相对改期的原文增量。原场次选择和实际时间换算仍由日历修改合同负责。
const englishNumbers: Readonly<Partial<Record<string, number>>> = {a:1,an:1,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19,twenty:20,thirty:30,forty:40,fifty:50,sixty:60};
const chineseNumbers = '零一二三四五六七八九';
const enNumber = String.raw`(?:\d{1,4}|(?:${Object.keys(englishNumbers).join('|')})(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?)`;
const enAmount = String.raw`(?:(?:a half|half an|half one) hour|${enNumber} (?:hours?|minutes?|mins?))`;
const enQuantity = new RegExp(String.raw`^(?:(back|later|earlier|forward) )?(?:by )?(${enAmount})(?: (earlier|later))?$`,'u');
const zhAmount = String.raw`(?:[一两二三]刻(?:钟)?|半(?:个)?小时|(?:\d{1,4}|[一二两三四五六七八九十]{1,3})\s*(?:个?小时|分钟))`;
// 数量、方向和尾句共用同一语法，避免把“向前提”误识别成向后挪。
export const zhDirection = String.raw`(?:推迟|延后|推后|延迟|顺延|提前|提早|(?:往|向)后(?:移动?|挪动?|放|调|推|顺延)?|(?:往|向)前(?:移动?|挪动?|放|调|提)?|后移|前移|后挪|前挪)`;
const zhQuantity = new RegExp(String.raw`^(${zhDirection})\s*(${zhAmount})$`,'u');

// 英中文数量仅在完整数字和受支持的时间单位同时出现时换算。
function durationMinutes(text: string): number {
    if (/^(?:a half|half an|half one) hour$|^半(?:个)?小时$/u.test(text))
        return 30;
    const quarter=/^([一两二三])刻(?:钟)?$/u.exec(text);
    if (quarter) return ('一二三'.indexOf(quarter[1].replace('两','二'))+1)*15;
    const en = /^(.+?)\s+(hours?|minutes?|mins?)$/u.exec(text);
    if (en) {
        const words = en[1].split(/[- ]/u);
        const tens = englishNumbers[words[0]] ?? Number.NaN;
        const units = englishNumbers[words[1]] ?? Number.NaN;
        const value = /^\d+$/u.test(en[1]) ? Number(en[1]) :
            words.length === 1 ? tens : tens >= 20 && tens % 10 === 0 && units > 0 && units < 10 ? tens + units : NaN;
        return value * (en[2].startsWith('hour') ? 60 : 1);
    }
    const zh = /^(\d+|[一二两三四五六七八九十]{1,3})\s*(个?小时|分钟)$/u.exec(text);
    if (!zh) return Number.NaN;
    const digits = zh[1].replaceAll('两','二');
    const han = /^(?:([一二三四五六七八九])?十([一二三四五六七八九])?|([一二三四五六七八九]))$/u.exec(digits);
    const value = /^\d+$/u.test(digits) ? Number(digits) :
        !han ? NaN : han[3] ? chineseNumbers.indexOf(han[3]) :
        10 * (han[1] ? chineseNumbers.indexOf(han[1]) : 1) + (han[2] ? chineseNumbers.indexOf(han[2]) : 0);
    return value * (zh[2].includes('小时') ? 60 : 1);
}

export const MAX_SNOOZE_MINUTES = 120;

// 复用原有完整相对改期证据，避免模型把已经说清楚的会议平移当成再提醒。
export function hasStandaloneShift(source: string): boolean {
    return shiftFromSource(source.normalize('NFKC').trim().toLowerCase().replace(/[。!?！？.]+$/u, '')) !== undefined;
}

// 回看模型抄录的数量和单位，确认整段来自原话且分钟数一致。
export function validatesSnoozeDuration(source: string, evidence: unknown, minutes: unknown): boolean {
    if (typeof evidence !== 'string' || evidence.length > 40 || typeof minutes !== 'number' ||
        !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_SNOOZE_MINUTES || hasStandaloneShift(source)) return false;
    const literal = evidence.normalize('NFKC').trim().toLowerCase();
    const text = source.normalize('NFKC').toLowerCase();
    const index = text.indexOf(literal);
    return index >= 0 && !/[\d零一二两三四五六七八九十]/u.test(text[index - 1] || '') &&
        durationMinutes(literal) === minutes;
}

// 命名场次与相对场次共用同一套方向及分钟判定。
export function shiftFromSource(text: string, verb?: string): number | undefined {
    const en = enQuantity.exec(text);
    if (en) {
        const signs = new Set([en[1],en[3],verb].flatMap(word =>
            /^(?:back|later|postpone|delay)$/u.test(word ?? '') ? [1] : /^(?:earlier|advance)$/u.test(word ?? '') ? [-1] : []));
        const minutes = durationMinutes(en[2]);
        if (en[1] !== 'forward' && signs.size === 1 && Number.isSafeInteger(minutes) && minutes > 0)
            return minutes * [...signs][0];
        return;
    }
    const zh = zhQuantity.exec(text);
    if (zh) {
        const minutes = durationMinutes(zh[2]);
        if (Number.isSafeInteger(minutes) && minutes > 0)
            return minutes * (shiftSign(zh[1]) ?? Number.NaN);
    }
}

// 只解析完整方向词。没有数量时仅供核实跟随方向，不能单独生成平移幅度。
const directionOnly=new RegExp('^'+zhDirection+'$','u');
export function shiftSign(text: string): -1 | 1 | undefined {
    if (!directionOnly.test(text)) return;
    return /^(?:提前|提早|(?:往|向)?前)/u.test(text) ? -1 : 1;
}
