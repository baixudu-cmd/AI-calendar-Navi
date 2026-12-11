// 独立日历连接入口：统一飞书、Microsoft、CalDAV 和只读公共 ICS 订阅。
import { createHttp, CalendarError } from './http.mjs';
import { parseICalendar } from './ical.mjs';
import { feishuConnector } from './feishu.mjs';
import { microsoftConnector } from './microsoft.mjs';
import { caldavConnector } from './caldav.mjs';
export { parseICalendar, exportICalendar } from './ical.mjs';
export { startMicrosoftDeviceLogin, pollMicrosoftDeviceLogin } from './microsoft.mjs';
export { CalendarError } from './http.mjs';

// 公共 ICS 地址仅供订阅，不允许被选作默认写入日历。
function icsConnector(account,options){const http=createHttp(options),url=account.credentials?.url||account.url;if(!url)throw new CalendarError('请输入公共 ICS 订阅地址。','INVALID_URL');return {
  // 读取一次订阅确认内容可用后再保存连接。
  async discover(){const response=await http(url);if(response.status!==200)throw new CalendarError(`公共日历读取失败（HTTP ${response.status}）。`);parseICalendar(response.text,{timezone:account.timezone||'UTC'});return[{id:url,url,name:account.name||'公共订阅',writable:false,provider:'ics',accountId:account.id}];},
  // 每次同步读取当前订阅内容，在明确范围内展开重复日程。
  async list({startDate,endDate,timezone=account.timezone||'UTC'}){const response=await http(url);if(response.status!==200)throw new CalendarError(`公共日历读取失败（HTTP ${response.status}）。`);return parseICalendar(response.text,{range:{startDate,endDate},timezone});},
  // 订阅没有写入接口，始终明确拒绝。
  async create(){throw new CalendarError('公共 ICS 订阅只支持读取，请选择可写日历。','READ_ONLY');}
};}

// 依据账户类型创建连接器，账户凭据由调用方的加密存储管理。
export function createCalendarConnector(account,options={}){if(!account||!account.id)throw new CalendarError('日历账户标识缺失。');if(account.provider==='feishu')return feishuConnector(account,options);if(account.provider==='microsoft')return microsoftConnector(account,options);if(account.provider==='caldav')return caldavConnector(account,options);if(account.provider==='ics')return icsConnector(account,options);throw new CalendarError('暂不支持这种日历账户。','UNSUPPORTED_PROVIDER');}
