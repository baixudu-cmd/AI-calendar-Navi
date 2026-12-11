// 会前提醒只补充已核对日程的入会信息，或者同一人的一件相关待办。
import { instant } from '../../calendar-connectors/time.mjs';
import { isEventReference } from '../connectors/references.mjs';

const MEETING_HOSTS = ['meeting.tencent.com', 'zoom.us', 'zoom.com', 'vc.feishu.cn', 'vc.larkoffice.com',
  'teams.microsoft.com', 'teams.live.com', 'meet.google.com', 'webex.com'];
const MEETING_PLATFORM = /腾讯会议|飞书会议|Zoom|Teams|Google Meet|Webex/iu;

// 只从明确的会议平台地址提取链接，不把备注里的任意网址发给微信。
function meetingLink(notes) {
  for (const found of notes.matchAll(/https:\/\/[^\s<>"'，。；）】]+/giu)) {
    const link = found[0].replace(/[),;.!?]+$/u, '');
    if (link.length > 360) continue;
    try {
      const url = new URL(link);
      if (url.username || url.password || url.port || url.pathname === '/') continue;
      if (MEETING_HOSTS.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return link;
    } catch { continue; }
  }
}

// 泛用的“密码”仅在能识别会议平台时使用，其他备注内容继续留在原日历。
function accessInfo(event) {
  const notes = typeof event.notes === 'string' ? event.notes.slice(0, 4000) : '';
  const link = meetingLink(notes);
  const explicit = /(?:^|[\n，；,;])[^\S\r\n]*(?:入会密码|会议密码|Meeting Password|Passcode)[^\S\r\n]*[:：]?[^\S\r\n]*([a-z0-9_+.!@#-]{3,24})(?=[^\S\r\n]*(?:$|[\r\n，。；,;）)]))/iu;
  const generic = /(?:^|[\n，；,;])[^\S\r\n]*(?:密码|Password)[^\S\r\n]*[:：]?[^\S\r\n]*([a-z0-9_+.!@#-]{3,24})(?=[^\S\r\n]*(?:$|[\r\n，。；,;）)]))/iu;
  const code = notes.match(explicit)?.[1] || (link || MEETING_PLATFORM.test(`${event.location || ''}\n${notes}`) ? notes.match(generic)?.[1] : undefined);
  return [link, code && `（密码 ${code}）`].filter(Boolean).join('\n') || undefined;
}

// 比较实际名称，姓名只有已经确认的业务实体才能用于关联。
function titleKey(title) { return title.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''); }
// 已确认的英文姓名按词核对，中文姓名可在紧邻的汉字中辨认。
function mentions(text, name) {
  if ([...titleKey(name)].length < 2) return false;
  if (/\p{Script=Han}/u.test(name)) return titleKey(text).includes(titleKey(name));
  const needle = name.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
  const haystack = text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
  return (` ${haystack} `).includes(` ${needle} `);
}
function relatedTitle(topic, title, confirmedPeople) {
  const eventKey = titleKey(topic), todoKey = titleKey(title);
  if ([...eventKey].length >= 5 && todoKey.includes(eventKey)) return true;
  return confirmedPeople.some(names => names.some(name => mentions(topic, name)) && names.some(name => mentions(title, name)));
}

// 来源快照来自实际日历回执，同名不同时间、系列、其他账户的信息都不能混入。
export async function meetingReminderExtra(repository, scope, job) {
  if (job.todo || !isEventReference(job.eventId)) return undefined;
  const source = (await repository.read(scope, 'calendar-references', job.eventId))?.data;
  const event = source?.snapshot;
  if (!source || source.deleted || source.kind === 'series' || !event || event.id !== source.externalId || event.title !== job.title) return undefined;
  const directory = event.timezone ? undefined : (await repository.read(scope, 'calendar-directories', source.calendarId))?.data;
  const sourceZone = event.timezone || directory?.timezone || job.timezone || 'Asia/Shanghai';
  try {
    if (instant(event.start, sourceZone) !== instant(job.start, job.timezone || sourceZone)) return undefined;
  } catch { return undefined; }
  const info = accessInfo(event);
  if (info) return info;
  const todos = (await repository.read(scope, 'core_user', 'todos'))?.data;
  if (!Array.isArray(todos) || !todos.length) return undefined;
  const confirmed = (await repository.read(scope, 'core_user', 'confirmed_memory'))?.data.entries || [];
  const people = confirmed.filter(item => item.status === 'active' && item.memory?.kind === 'alias' && item.memory.entityKind === 'person')
    .map(item => [item.memory.alias, item.memory.canonical].filter(term => typeof term === 'string'));
  const matches = todos.filter(item => item.status !== 'shelved' && typeof item.title === 'string' && relatedTitle(event.title, item.title, people));
  if (matches.length !== 1) return undefined;
  const [item] = matches;
  const title = [...item.title.replace(/\s+/gu, ' ').trim()].slice(0, 60).join('');
  if (title) return `顺便提醒，还有一件「${title}」。`;
}
