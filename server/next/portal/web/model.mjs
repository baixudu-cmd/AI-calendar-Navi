// 网页只投影服务器确认的账户和同步事实，日期与冲突文案不推断授权或执行成功。

const PROVIDERS = { feishu: '飞书', caldav: 'CalDAV', icloud: '苹果日历' };

// 未验证的CalDAV来源继续使用协议名称，不能仅凭提供方就假称iCloud。
export function providerName(provider) { return PROVIDERS[provider] || '日历账户'; }

// 空值和异常文本使用有界回退，界面不会直接拼接HTML。
export function text(value, fallback = '', maximum = 1000) { return typeof value === 'string' ? value.slice(0, maximum) : fallback; }

// 日期表单按用户本地日期初始化，不通过UTC切日造成前一天或后一天。
export function defaultRange(now = new Date()) {
  const format = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const end = new Date(now); end.setDate(end.getDate() + 30);
  return { startDate: format(now), endDate: format(end) };
}

// 页面只允许选择当前服务器标记可写的日历，不用旧账户名称猜权限。
export function writableCalendars(view, provider) { return (Array.isArray(view?.calendars) ? view.calendars : []).filter(item => item?.writable === true && (!provider || item.provider === provider)); }

// 已经配对的日历继续使用原设置，不能再引导用户建立第二条复制路径。
export function unpairedCalendars(view, provider) {
  const occupied = new Set((Array.isArray(view?.sync?.pairs) ? view.sync.pairs : []).flatMap(pair => [pair.left?.calendarId, pair.right?.calendarId]));
  return writableCalendars(view, provider).filter(calendar => !occupied.has(calendar.id));
}

// 同步启用开关兼容宿主和安全投影名称；明确关闭时不可由网页绕过。
export function canEnableSync(view) { return view?.sync?.available === true && view.sync.canEnable !== false && view.sync.allowEnable !== false; }

// 所有选择都来自服务器提供的冲突动作，页面不添加供应商不支持的处理。
export function conflictChoices(conflict) { return (Array.isArray(conflict?.choices) ? conflict.choices : []).filter(choice => ['left', 'right', 'link', 'keep_both'].includes(choice)); }

// 冲突采用真实日程标题或明确删除状态，避免把内部编号显示给用户。
export function eventTitle(event) { return event?.absent ? '这边已删除' : event?.unavailable || event?.error ? '暂时无法读取' : text(event?.title || event?.value?.title, '未命名日程', 240); }

// 显示双方时区中的实际时刻，缺少有效时区时使用中国日程默认时区。
export function eventTime(event, timezone = 'Asia/Shanghai') {
  if (event?.absent || event?.unavailable || event?.error) return '';
  const start = event?.start || event?.value?.start, end = event?.end || event?.value?.end;
  if (typeof start !== 'string') return '';
  if(event.allDay===true&&/^\d{4}-\d{2}-\d{2}$/.test(start)){const endMs=typeof end==='string'?Date.parse(end+'T00:00:00Z'):Date.parse(start+'T00:00:00Z')+86400000;if(!Number.isFinite(endMs))return '时间需要重新核对';const last=new Date(endMs-86400000).toISOString().slice(0,10);return start+(last!==start?' 至 '+last:'')+' 全天';}
  if (!/T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(start)) return text(start, '', 40) + (typeof end === 'string' ? ' 至 ' + end.slice(0, 40) : '');
  try {
    const format = value => new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
    return format(start) + (typeof end === 'string' ? ' 至 ' + format(end) : '');
  } catch { return '时间需要重新核对'; }
}

// 选择删除的一边时，按钮明确告知会删除另一边，不能用含糊的“采用版本”。
export function choiceLabel(choice, conflict, pair) {
  if (choice === 'link') return '关联这两项';
  if (choice === 'keep_both') return '分别保留';
  const source = conflict?.[choice], name = providerName(pair?.[choice]?.provider);
  return source?.absent ? `按${name}删除另一边` : `采用${name}这版`;
}

// 预览只描述已经读到的数量，不把待核对事项算成已完成复制。
export function previewCounts(pair) {
  const summary = pair?.summary || {};
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return { left: count(summary.supported?.left), right: count(summary.supported?.right), unsupported: Number.isSafeInteger(summary.unsupportedCount) && summary.unsupportedCount>=0 ? summary.unsupportedCount : Array.isArray(summary.unsupported) ? summary.unsupported.length : 0, duplicates: Array.isArray(summary.possibleDuplicates) ? summary.possibleDuplicates.length : 0 };
}

// 服务器状态文案优先；回退只解释已经确认的同步状态。
export function pairStatus(pair) {
  if (pair?.state === 'preview') return { label: pair.previewExpired ? '预览已过期' : '等待确认', kind: 'warning' };
  if (pair?.state === 'paused') return { label: '已暂停', kind: '' };
  if (['conflict', 'uncertain', 'blocked', 'needs_attention'].includes(pair?.status?.state)) return { label: pair.status.state === 'uncertain' ? '正在核对' : '等待你核对', kind: 'warning' };
  if ((pair?.conflicts || []).some(item => item.state === undefined || item.state === 'open')) return { label: '等待你核对', kind: 'warning' };
  return { label: pair?.state === 'active' ? '正在同步' : '尚未开始', kind: pair?.state === 'active' ? 'active' : '' };
}

// 重定向只允许真正的飞书官方HTTPS授权页，错误地址不能带走用户。
export function trustedAuthorizationUrl(value) {
  try { const url = new URL(value); if (url.protocol !== 'https:' || url.hostname !== 'accounts.feishu.cn' || url.username || url.password || url.port || url.pathname !== '/open-apis/authen/v1/authorize') return null; return url.href; } catch { return null; }
}

// 专属日历地址只作为文本和复制内容使用，仍拒绝可执行协议和夹带用户名密码的地址。
function hostedUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 8192) return false;
  try { const url = new URL(value); return !url.username && !url.password && !url.hash && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)); } catch { return false; }
}

// 一次性结果只复制对应动作允许的字段，不从普通view恢复密码或订阅秘密。
export function issuedHostedSecret(action, result) {
  const device = action === 'hosted_device_create', feed = action === 'hosted_feed_create';
  if (!device && !feed) return null;
  const value = device ? result?.credential : result?.feed;
  if (!value || typeof value.credentialId !== 'string' || !value.credentialId || value.credentialId.length > 300 || typeof value.label !== 'string' || value.label.length > 120) return null;
  if (device && (typeof value.username !== 'string' || !value.username || value.username.length > 300 || typeof value.password !== 'string' || !value.password || value.password.length > 1024 || !hostedUrl(value.serverUrl) || !hostedUrl(value.calendarUrl))) return null;
  if (feed && !hostedUrl(value.url)) return null;
  return device ? { kind: 'device', credentialId: value.credentialId, label: value.label, username: value.username, password: value.password, serverUrl: value.serverUrl, calendarUrl: value.calendarUrl } : { kind: 'feed', credentialId: value.credentialId, label: value.label, url: value.url };
}

// 关闭结果时撤掉当前页面对秘密的引用，元数据不能再次还原这些值。
export function forgetHostedSecret(value) { if (value && typeof value === 'object') for (const key of ['password', 'url', 'username', 'serverUrl', 'calendarUrl']) if (Object.hasOwn(value, key)) value[key] = ''; }

// 设备和订阅只展示本人可管理的连接，内部服务凭据不会成为网页操作。
export function hostedConnections(view) { return (Array.isArray(view?.hosted?.credentials) ? view.hosted.credentials : []).filter(value => value && ['device', 'feed'].includes(value.kind) && typeof value.credentialId === 'string').map(value => ({ credentialId: value.credentialId, label: text(value.label, value.kind === 'feed' ? '日历订阅' : '日历设备', 120), kind: value.kind, status: ['active', 'revoked'].includes(value.status) ? value.status : 'unknown', createdAt: text(value.createdAt, '', 80) })); }

// 页面提交的滚动窗口使用选中日历时区，旧固定日期仍可以明确选择。
export function syncPreviewInput(form,view){
 const leftCalendarId=form.elements.leftCalendarId.value,rightCalendarId=form.elements.rightCalendarId.value;
 if(form.elements.rangeMode?.value!=='fixed'){const calendar=(view.calendars||[]).find(item=>item.id===leftCalendarId);return{leftCalendarId,rightCalendarId,window:{mode:'rolling',pastDays:7,futureDays:90,timezone:calendar?.timezone||'Asia/Shanghai'}};}
 return{leftCalendarId,rightCalendarId,range:{startDate:form.elements.startDate.value,endDate:form.elements.endDate.value}};
}
// 滚动日期与初次预览分别说明，不能用旧初始日期冒充当前范围。
export function syncRangeLabel(pair){const range=pair.effectiveRange||pair.range;if(!range)return'';const dates=text(range.startDate,'',10)+' 至 '+text(range.endDate,'',10);return pair.window?.mode==='rolling'?'持续同步 · '+dates:dates;}
// 只有三个通知开关和明确时间会进入设置请求。
export function notificationInput(form){return{remindersEnabled:form.elements.remindersEnabled.checked,morningEnabled:form.elements.morningEnabled.checked,eveningEnabled:form.elements.eveningEnabled.checked,morningTime:form.elements.morningTime.value,eveningTime:form.elements.eveningTime.value,timezone:form.elements.timezone.value};}

// 复制冲突必须展示实际循环条件和单次变动，不能只显示同名母项。
export function recurrenceLabel(event){const rule=event?.recurrence?.rule;if(typeof rule!=='string')return '';const fields=Object.fromEntries(rule.split(';').map(part=>part.split('='))),unit={DAILY:'天',WEEKLY:'周',MONTHLY:'月',YEARLY:'年'}[fields.FREQ];if(!unit)return '重复日程';const pieces=['每'+(fields.INTERVAL&&fields.INTERVAL!=='1'?fields.INTERVAL:'')+unit],days={MO:'周一',TU:'周二',WE:'周三',TH:'周四',FR:'周五',SA:'周六',SU:'周日'};if(fields.BYDAY)pieces.push(fields.BYDAY.split(',').map(day=>{const m=/^([+-]?\d+)?([A-Z]{2})$/.exec(day);return m?(m[1]?(Number(m[1])<0?'倒数第'+Math.abs(Number(m[1])):'第'+Number(m[1]))+'个':'')+(days[m[2]]||m[2]):day;}).join('、'));if(fields.BYMONTH)pieces.push(fields.BYMONTH.split(',').join('、')+'月');if(fields.BYMONTHDAY)pieces.push(fields.BYMONTHDAY.split(',').map(day=>Number(day)<0?'倒数第'+Math.abs(Number(day))+'天':day+'日').join('、'));if(fields.COUNT)pieces.push('共'+fields.COUNT+'次');if(fields.UNTIL)pieces.push('截至'+fields.UNTIL.slice(0,4)+'-'+fields.UNTIL.slice(4,6)+'-'+fields.UNTIL.slice(6,8));if(fields.WKST&&days[fields.WKST])pieces.push('每周从'+days[fields.WKST]+'算起');return pieces.join('，');}
