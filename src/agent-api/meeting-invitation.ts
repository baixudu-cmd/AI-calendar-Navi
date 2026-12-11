// 提取会议平台邀请里的原始字段。服务端只校验与补齐字段，由模型判断用户想做什么。
import { instant } from '../calendar/zoned-time.js';

const providers = [
  { name: '腾讯会议', brand: /腾讯会议|Tencent Meeting|VooV Meeting/iu, hosts: ['meeting.tencent.com', 'voovmeeting.com'] },
  { name: '飞书会议', brand: /飞书会议|飞书视频会议|Feishu Meeting|Lark Meeting/iu, hosts: ['vc.feishu.cn', 'vc.larksuite.com'] },
  { name: 'Zoom', brand: /Zoom Meeting|Zoom 会议|Zoom 云会议/iu, hosts: ['zoom.us', 'zoom.com', 'zoomgov.com'] },
] as const;
const labelSeparator = /\r?\n|[^\S\r\n]+(?=(?:会议主题|主题|Topic|会议时间|时间|Time|会议号|#腾讯会议|Meeting ID|会议密码|入会密码|密码|Passcode|Password|备注|Note)\s*[:：])/iu;
const labeled = /^(?<label>会议主题|主题|Topic|会议时间|时间|Time|会议号|会议号码|#腾讯会议|Meeting ID|会议密码|入会密码|密码|Passcode|Password|备注|Note)\s*[:：]\s*(?<value>.+)$/iu;
const phoneNumber = /^[\d\s\u00a0-]+$/u;
const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const commonZones: Readonly<Record<string, string>> = {
  beijing: 'Asia/Shanghai', shanghai: 'Asia/Shanghai', china: 'Asia/Shanghai', '中国标准': 'Asia/Shanghai', 北京: 'Asia/Shanghai', 上海: 'Asia/Shanghai',
  pacific: 'America/Los_Angeles', mountain: 'America/Denver', central: 'America/Chicago', eastern: 'America/New_York',
};

type InvitationClock = { time: string; evidence: string };
type InvitationTime = { date?: string; monthDay?: string; start?: InvitationClock; end?: InvitationClock; zone?: string; offset?: string };
export type MeetingInvitation = {
  platform: typeof providers[number]['name'];
  title?: string;
  meetingNumber?: string;
  link?: string;
  passcode?: string;
  notes?: string[];
  time?: InvitationTime;
  ambiguous?: boolean;
};

// 按原始链接的域名归属识别平台，不抓取页面或提取链接以外的信息。
function providerForLink(link: string) {
  try {
    const url = new URL(link);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
    return providers.find(provider => provider.hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host)));
  } catch { return undefined; }
}

// 识别三类邀请常用的日期格式。年份原文省略时，仅核对月日。
function dateForInvitation(line: string): Pick<InvitationTime, 'date' | 'monthDay'> {
  let year, month, day;
  const numeric = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/u.exec(line);
  const chinese = /(?:(\d{4})年\s*)?(\d{1,2})月\s*(\d{1,2})[日号]/u.exec(line);
  const english = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,\s*(\d{4}))?\b/u.exec(line);
  if (numeric || chinese) [, year, month, day] = (numeric || chinese)!;
  else if (english) {
    const index = months.indexOf(english[1].slice(0, 3).toLowerCase());
    if (index < 0) return {};
    [, , day, year] = english;
    month = String(index + 1);
  }
  if (!month || !day) return {};
  const monthDay = month.padStart(2, '0') + '-' + day.padStart(2, '0');
  return year ? { date: year + '-' + monthDay } : { monthDay };
}

// 时区里的冒号不算会议钟点，12 小时制按原文 AM/PM 转换。
function invitationTime(raw: string): InvitationTime {
  const line = raw.normalize('NFKC');
  const offsetText = /\b(?:GMT|UTC)(?:\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?)?/iu.exec(line);
  const named = /\b(pacific|mountain|central|eastern)\s+(?:(?:standard|daylight)\s+)?time\b|\b(beijing|shanghai|china)\b|中国标准|北京|上海/iu.exec(line);
  const clockLine = offsetText ? line.slice(0, offsetText.index) + ' '.repeat(offsetText[0].length) + line.slice(offsetText.index + offsetText[0].length) : line;
  const clocks = [...clockLine.matchAll(/(?<![\d:])(?:(上午|下午|晚上|凌晨)\s*)?([01]?\d|2[0-3]):([0-5]\d)(?![\d:])(?:\s*(AM|PM)\b)?/giu)].flatMap(match => {
    const [, cn, hourText, minute, en] = match;
    let hour = Number(hourText);
    if (en && !(hour >= 1 && hour <= 12)) return [];
    if (en) hour = hour % 12 + (en.toLowerCase() === 'pm' ? 12 : 0);
    if (cn && ['下午', '晚上'].includes(cn) && hour < 12) hour += 12;
    if (cn === '凌晨' && hour === 12) hour = 0;
    const evidence = match[0].trim();
    return [{ time: String(hour).padStart(2, '0') + ':' + minute, evidence }];
  });
  const offset = offsetText ? offsetText[1] ? offsetText[1] + offsetText[2].padStart(2, '0') + ':' + (offsetText[3] || '00') : 'Z' : undefined;
  return { ...dateForInvitation(line), ...(offset ? { offset } : named ? { zone: commonZones[(named[1] || named[2] || named[0]).toLowerCase()] } : {}),
    ...(clocks.length <= 2 ? { start: clocks[0], end: clocks[1] } : {}) };
}

// 多份不同会议信息不会被合并成一场。没有原始字段只提到平台时，保留原解析流程。
export function parseMeetingInvitation(text: string): MeetingInvitation | undefined {
  const links = [...new Set((text.match(/https:\/\/[^\s<>"'）。，；！？,]+/giu) ?? []).map(link => link.replace(/[)]+$/u, '')))].filter(link => providerForLink(link));
  const lines = text.split(labelSeparator).map(line => line.trim());
  const brandMatches = providers.filter(provider => provider.brand.test(text));
  const linkedProviders = [...new Set(links.map(link => providerForLink(link)!))];
  const provider = linkedProviders[0] || brandMatches[0];
  if (!provider) return;
  const fields = new Map<string, string[]>();
  for (const line of lines) {
    const entry = labeled.exec(line)?.groups;
    if (!entry) continue;
    const name = entry.label.toLowerCase();
    fields.set(name, [...(fields.get(name) || []), entry.value.trim()]);
  }
  const values = (...keys: string[]) => [...new Set(keys.flatMap(key => fields.get(key) || []))];
  const titles = values('会议主题', '主题', 'topic');
  const times = values('会议时间', '时间', 'time');
  const numbers = values('会议号', '会议号码', '#腾讯会议', 'meeting id').filter(value => phoneNumber.test(value))
    .map(value => value.replace(/[\s-]+/gu, '')).filter(value => value.length >= 6 && value.length <= 16);
  const passwords = values('会议密码', '入会密码', '密码', 'passcode', 'password').filter(value => /^[\p{L}\p{N}!@#$%^&*+_.=-]{1,40}$/u.test(value));
  if (!titles.length && !times.length && !numbers.length) return;
  if (!links.length && !numbers.length && !passwords.length && !(titles.length && times.length)) return;
  if (linkedProviders.length > 1 || titles.length > 1 || times.length > 1 || new Set(numbers).size > 1 || passwords.length > 1 || links.length > 1)
    return { platform: provider.name, ambiguous: true };
  const zoomNumber = provider.name === 'Zoom' && links[0] ? /\/j\/(\d{6,16})(?:[/?#]|$)/u.exec(new URL(links[0]).pathname)?.[1] : undefined;
  const meetingNumber = numbers[0] || zoomNumber;
  return { platform: provider.name, title: titles[0], meetingNumber, link: links[0], passcode: passwords[0],
    notes: values('备注', 'note'), time: times[0] ? invitationTime(times[0]) : undefined };
}

// 有明确时区但与个人日历不一致时，请用户确认当地钟点，避免把国外时间写成本地时间。
function usesCalendarClock(date: string, time: string, invitation: InvitationTime, timezone: string): boolean {
  if (!invitation.offset && !invitation.zone) return true;
  try {
    const local = instant(date + ' ' + time, timezone);
    const source = invitation.offset ? instant(date + 'T' + time + ':00' + invitation.offset) : instant(date + ' ' + time, invitation.zone);
    return local === source;
  } catch { return false; }
}

// 补齐模型没带上的邀请字段。开始时间仍要再次通过既有的原文证据合同。
export function reconcileMeetingInvitation(params: Record<string, unknown>, invitation: MeetingInvitation, timezone: string, previewOnly = false): string | undefined {
  if (invitation.ambiguous) return '这段里有不止一组会议信息，先问用户要哪一场。';
  const supplied = invitation.time;
  const date = typeof params.date === 'string' ? params.date : undefined;
  if (supplied && date && (supplied.date && date !== supplied.date || supplied.monthDay && date.slice(5) !== supplied.monthDay)) {
    return '邀请日期和填写的日期不同，请按邀请日期核对。';
  }
  if (supplied && !previewOnly) {
    const { start, end } = supplied;
    if (!start || params.startTime !== start.time) return '没对上邀请的开始时间，请先核对。';
    if (date && !usesCalendarClock(date, start.time, supplied, timezone)) return '邀请里的时区与当前日历不同，请先核对当地日期和钟点。';
    params.startTimeEvidence = start.evidence;
    if (end) {
      if (end.time <= start.time || params.endDate && params.endDate !== date) {
        return '请先核对邀请的结束日期。';
      }
      params.endTime = end.time;
    } else if (params.endTime !== undefined) return '邀请里没有对应的结束时间，请保留实际已知字段。';
  }
  if (invitation.title) params.title = invitation.title;
  params.location = invitation.platform + (invitation.meetingNumber ? ' ' + invitation.meetingNumber : '');
  const notes = [...(invitation.notes || []), ...(invitation.link ? ['入会链接 ' + invitation.link] : []),
    ...(invitation.passcode ? ['密码 ' + invitation.passcode] : [])];
  if (notes.length) params.notes = notes.join('\n');
  else delete params.notes;
  return;
}
