// 只从用户原话核实名称、时段与「有空才建」的条件，日历读写仍由原执行器完成。
import { copyDayOffset, copyLocalClock, readCopyDate, type CopyClock } from '../contract/copy-date.js';

const enAvailability = String.raw`(?:only\s+)?(?:if|provided(?: that)?|as long as)\s+(?:i\s+am\s+(?:free|available)|i['’]m\s+(?:free|available)|i\s+(?:have\s+(?:nothing|no conflict)(?:\s+scheduled)?|(?:do not|don['’]t)\s+have\s+anything\s+scheduled)|(?:my|the)\s+calendar\s+is\s+clear)(?:\s+(?:then|at that time))?`;
const zhAvailability = String.raw`(?:只在|如果|要是|若|只要)(?:我)?(?:到时|到时候|那时|那时候|当时|那段时间)?(?:有空|没安排|没有安排|没别的安排|没有冲突|不冲突)(?:的话|时)?`;
const availability = '(?:'+enAvailability+'|'+zhAvailability+')';
const head = new RegExp('^'+availability+'\\s*[,，]\\s*','iu');
const tail = new RegExp('(?:[,，]\\s*|\\s*\\b(?=only|if|provided|as long as)|(?=只在|如果|要是|若|只要))'+availability+'$','iu');
const englishCreate=/^(?:(?:please|can you|could you)\s+)*(?:add|create|schedule|book)\s+(?:(?:(?:an?|the|new)\s+)*(?:event|appointment|meeting)(?:\s+(?:called|named|titled)\s+|\s+(?=(?:at|on|for|from|today|tomorrow|tonight|this|next)\b|["'“「『])))?/iu;
const chineseCreate=/^(?:请|帮我|麻烦)?(?:新建(?:一个|一场)?(?:日程|会议)?|新增(?:一个|一场)?(?:日程|会议)?|记个日程|安排)(?:叫|名为|标题为)?\s*/u;
const chineseAfterTime=/^(.*?)(?:帮我|请|麻烦)?(?:新建(?:一个|一场)?(?:日程|会议)?|新增(?:一个|一场)?(?:日程|会议)?|记个日程|安排)(?:叫|名为|标题为)?\s*(.+)$/u;
const quoted=/[“「『][^”」』\n]{1,160}[”」』]|"[^"\n]{1,160}"|(?<!\p{L})'[^'\n]{1,160}'(?!\p{L})/gu;
const clockToken=String.raw`(?:[0-9]{1,2}:[0-5][0-9]|(?:凌晨|早上|上午|下午|傍晚|晚上)[0-9]{1,2}点(?:半|一刻|三刻|[0-5]?[0-9]分)?)`;
const timeRange = new RegExp('('+clockToken+')(?:\\s*(?:to\\b|到|至|[-–—])\\s*('+clockToken+'))?','giu');
const compound=/[?？;；\n\r]|\b(?:and|or|unless|otherwise|then|cancel|reschedule|notify|invite|remind|email|send)\b|否则|或者|另外|顺便|同时|再(?:加|新建|安排)|取消|删除|改期|提醒|发(?:短信|微信|邮件|消息)|邀请/iu;

// 纯忙闲条件必须占据独立的前缀或后缀，标题、引文和其他条件不参与授权。
export function explicitAvailabilityCondition(text: string | undefined): string | undefined {
    const raw=text?.normalize('NFKC').trim().replace(/[。.!！]+$/u,'');
    if (!raw || raw.length>300 || /[\n\r?？;]/u.test(raw)) return;
    const prefix=head.exec(raw), suffix=tail.exec(raw);
    if (Boolean(prefix) === Boolean(suffix) || !prefix && !suffix) return;
    const rest=(prefix ? raw.slice(prefix[0].length) : raw.slice(0,suffix?.index)).trim();
    const unquoted=rest.replace(quoted,' ');
    if (compound.test(unquoted)) return;
    if (!englishCreate.test(rest) && !chineseCreate.test(rest) && !chineseAfterTime.test(rest)) return;
    return rest;
}

// 已指定 24 小时钟点或明确中文时段；模糊口语仍由普通工具链澄清。
function clock(value: string): number | undefined {
    const bare=/^(\d{1,2}):([0-5]\d)$/u.exec(value);
    const chinese=/^(凌晨|早上|上午|下午|傍晚|晚上)(\d{1,2})点(半|一刻|三刻|[0-5]?\d分)?$/u.exec(value);
    if (bare) {
        const hour = Number(bare[1]);
        return hour <= 23 ? hour * 60 + Number(bare[2]) : undefined;
    }
    if (!chinese) return;
    const hour = Number(chinese[2]);
    if (hour < 1 || hour > 12) return;
    const period = chinese[1];
    const afternoon = /^(?:下午|傍晚|晚上)$/u.test(period);
    const adjusted = hour === 12 && period === '晚上' ? 24
        : hour === 12 && period === '上午' ? 12
        : hour % 12 + (afternoon ? 12 : 0);
    const groups: Readonly<Partial<Record<string, number>>> = { 半: 30, 一刻: 15, 三刻: 45 };
    const minute = groups[chinese[3]] ?? Number(chinese[3]?.slice(0, -1) || 0);
    return adjusted * 60 + minute;
}

// 取实际日期内的钟点，跨日另记日期。
function formatClock(minutes: number): string {
    return [Math.floor(minutes / 60) % 24, minutes % 60].map(part => String(part).padStart(2, '0')).join(':');
}
// 日期从钟点之外的文字中读取，只接受明确的单日。
function dateFromRemainder(value: string, context: CopyClock) {
    const parts=value.trim().toLowerCase().replace(/^(?:on|for|from|在)\s*/u,'').replace(/\s+(?:on|for|from|at)$/u,'').trim();
    return readCopyDate(/^(?:tonight|this evening|今晚)$/u.test(parts) ? 'today' : parts,context);
}

// 只有原话可逐项核对的单个日程才可恢复成新建；先抽明确标题，再核对日期和时段。
export function availabilityCreateDraft(text: string, context: CopyClock) {
    const statement=explicitAvailabilityCondition(text);
    if (!statement) return;
    const quotedTitles=[...statement.matchAll(quoted)];
    let body=statement.replace(englishCreate,'').replace(chineseCreate,'').trim(), title;
    if (quotedTitles.length===1) {
        const rawTitle=quotedTitles[0][0];
        title=rawTitle.slice(1,-1).trim();
        const chinese=chineseAfterTime.exec(body);
        body=chinese && chinese[2]===rawTitle ? chinese[1].trim() :
            body.replace(new RegExp(String.raw`(?:\b(?:called|named|titled)\s+)?`+rawTitle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'iu'),' ').trim();
    } else if (!quotedTitles.length) {
        const named=/^([^,，.。]{1,160}?)\s+(?:on|for)\s+(.+)$/iu.exec(body);
        if (!named) return;
        [,title,body]=named;
    } else return;
    if (!title || !/\p{L}/u.test(title)) return;
    const windows=[...body.matchAll(timeRange)];
    if (windows.length!==1) return;
    const match = windows[0];
    const start = clock(match[1]);
    const end = match[2] ? clock(match[2]) : undefined;
    if (start === undefined || (match[2] && (end === undefined || end <= start))) return;
    const rest=(body.slice(0,match.index)+' '+body.slice(match.index+match[0].length)).replace(/\s+/g,' ').trim();
    const statedDate = dateFromRemainder(rest, context);
    if (!statedDate) return;
    const date = copyDayOffset(statedDate, Math.floor(start / 1440));
    const startTime = formatClock(start);
    const local = copyLocalClock(context);
    if (!date || !local || date < local.date || date === local.date && startTime <= local.time.slice(0, 5)) return;
    const endDate = end === undefined ? undefined : copyDayOffset(statedDate, Math.floor(end / 1440));
    return {
        title, date, startTime, startTimeEvidence: match[1].trim(),
        ...(end !== undefined && { endTime: formatClock(end) }),
        ...(endDate && endDate !== date && { endDate }),
    };
}
