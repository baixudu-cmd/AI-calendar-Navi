// 通过 CalDAV 发现日历、读取日程和创建 ICS 资源，兼容 iCloud 应用专用密码。
import { randomUUID, createHash } from 'node:crypto';
import { createHttp, CalendarError } from './http.mjs';
import { parseICalendar, exportICalendar } from './ical.mjs';
import { rangeTimes } from './time.mjs';
import { parseXml, descendants, textOf, successfulProps, xmlEscape } from './xml.mjs';
const NS='xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';

// 校验服务器给出的资源 URL，凭据只允许留在同源或 iCloud 服务器之间。
function resourceUrl(value,base){let next;try{next=new URL(value,base);}catch{throw new CalendarError('CalDAV 服务器返回了无效资源地址。');}const origin=new URL(base);if(next.protocol!=='https:'||next.origin!==origin.origin&&!(origin.hostname.endsWith('.icloud.com')&&next.hostname.endsWith('.icloud.com')))throw new CalendarError('CalDAV 服务器返回了其他站点的资源地址。','UNSAFE_REDIRECT');return next.href;}
// 生成 PROPFIND XML，只请求本模块需要的属性。
function propfind(properties){return`<?xml version="1.0" encoding="UTF-8"?><d:propfind ${NS}><d:prop>${properties}</d:prop></d:propfind>`;}
// 将接口权限描述转换为写入权限，没有明确权限时按只读处理。
function writable(props){return props.some(prop=>descendants(prop,'current-user-privilege-set').some(priv=>descendants(priv,'write').length||descendants(priv,'write-content').length&&descendants(priv,'bind').length||descendants(priv,'all').length));}

// REPORT 必须确认每个资源的日程正文完整，不能把 207 内的失败或缺失正文当作空日历。
function reportCalendarData(response){
  const failed=()=>new CalendarError('CalDAV 部分日程未能读取，暂时无法确认忙闲，请重新同步。','PARTIAL_RESPONSE');
  const status=response.children.find(node=>node.name==='status');
  if(status&&!/\s2\d\d\s/.test(status.text))throw failed();
  const result=[];
  for(const stat of response.children.filter(node=>node.name==='propstat')){
    const data=descendants(stat,'calendar-data');
    if(!data.length)continue;
    if(!/\s2\d\d\s/.test(textOf(stat,'status')))throw failed();
    for(const node of data){if(!node.text.trim())throw failed();result.push({text:node.text,etag:textOf(stat,'getetag')});}
  }
  if(!result.length)throw failed();
  return result;
}

// 创建账户连接器，不修改服务器现有日历或配置。
export function caldavConnector(account,options={}){
  const credentials=account.credentials||{},base=credentials.url||account.url||'https://caldav.icloud.com/',http=createHttp(options);
  if(!credentials.username||!credentials.password)throw new CalendarError('请输入 CalDAV 账户和应用专用密码。','AUTH_REQUIRED');
  const authorization=`Basic ${Buffer.from(`${credentials.username}:${credentials.password}`,'utf8').toString('base64')}`;
  // 统一认证和 HTTP 状态检查，不暴露认证头与响应正文。
  async function dav(url,method,body,headers={}){const response=await http(resourceUrl(url,base),{method,headers:{Authorization:authorization,'Content-Type':'application/xml; charset=utf-8',...headers},body});if(response.status<200||response.status>=300)throw new CalendarError(response.status===412?'同一日程已经存在，请先同步确认。':`CalDAV 操作失败（HTTP ${response.status}）。`,response.status===412?'ALREADY_EXISTS':`HTTP_${response.status}`);return response;}
  // 查询资源的 WebDAV 属性。
  async function properties(url,body,depth='0'){return parseXml((await dav(url,'PROPFIND',propfind(body),{Depth:depth})).text);}
  return {
    // 逐步发现 principal、calendar-home-set 和日历集合。
    async discover(){let current=base;const initial=await properties(current,'<d:current-user-principal/><c:calendar-home-set/><d:resourcetype/>');let home=textOf(descendants(initial,'calendar-home-set')[0]||{children:[]},'href');if(!home){const principal=textOf(descendants(initial,'current-user-principal')[0]||{children:[]},'href');if(!principal)throw new CalendarError('CalDAV 服务器没有提供账户主体地址。','DISCOVERY_FAILED');current=resourceUrl(principal,current);const principalProps=await properties(current,'<c:calendar-home-set/>');home=textOf(descendants(principalProps,'calendar-home-set')[0]||{children:[]},'href');}if(!home)throw new CalendarError('CalDAV 账户没有日历目录。','DISCOVERY_FAILED');const homeUrl=resourceUrl(home,current),tree=await properties(homeUrl,'<d:displayname/><d:resourcetype/><d:current-user-privilege-set/><c:supported-calendar-component-set/>','1');const calendars=[];for(const response of descendants(tree,'response')){const props=successfulProps(response);if(!props.some(p=>descendants(p,'calendar').length))continue;const url=resourceUrl(textOf(response,'href'),homeUrl);calendars.push({id:url,url,name:props.map(p=>textOf(p,'displayname')).find(Boolean)||account.name||'CalDAV 日历',writable:writable(props),provider:'caldav',accountId:account.id});}return calendars;},
    // REPORT 查询限定时间范围，由服务端展开重复事件再读取；不支持展开时本地保留规则。
    async list({calendar,startDate,endDate,timezone='UTC'}){const range=rangeTimes({startDate,endDate,timezone}),stamp=n=>new Date(n).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z'),start=stamp(range.start),end=stamp(range.end),url=calendar.url||calendar.id;const body=`<?xml version="1.0" encoding="UTF-8"?><c:calendar-query ${NS}><d:prop><d:getetag/><c:calendar-data><c:expand start="${start}" end="${end}"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${start}" end="${end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;const tree=parseXml((await dav(url,'REPORT',body,{Depth:'1'})).text),events=[];for(const response of descendants(tree,'response')){const href=resourceUrl(textOf(response,'href'),url);for(const data of reportCalendarData(response))events.push(...parseICalendar(data.text,{range:{startDate,endDate},timezone}).map(e=>({...e,url:href,etag:data.etag})));}return events;},
    // 资源名由幂等请求标识派生，If-None-Match 防止重复覆盖。
    async create({calendar,event,requestId}){if(!calendar.writable)throw new CalendarError('所选 CalDAV 日历没有写入权限。','READ_ONLY');const uid=requestId||event.id||randomUUID();if(typeof uid!=='string'||uid.length>1024)throw new CalendarError('日程请求标识无效。');const resource=/^[a-zA-Z0-9_.@-]{1,180}$/.test(uid)?uid:createHash('sha256').update(uid).digest('hex');const url=new URL(`${encodeURIComponent(resource)}.ics`,`${calendar.url||calendar.id}`.replace(/\/?$/,'/')).href;const stored={...event,id:uid,busy:event.busy!==false};const response=await dav(url,'PUT',exportICalendar([stored]),{'Content-Type':'text/calendar; charset=utf-8','If-None-Match':'*'});return {...stored,url,etag:response.headers.get('etag')||''};}
  };
}
