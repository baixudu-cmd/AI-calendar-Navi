// 日历读取完整性门禁供目标修改和删除共用，部分列表不能作为执行依据。
import type {FeishuCalendarEvent} from './feishu/types.js';
// 旧adapter没有完整性字段时沿用既有成功合同，明确partial或complete:false时拒绝。
export function hasCompleteCalendarList(result:unknown):result is {ok:true;data:FeishuCalendarEvent[]}{
 if(!result||typeof result!=='object')return false;
 const value=result as Record<string,unknown>;
 return value.ok===true&&Array.isArray(value.data)&&value.partial!==true&&value.complete!==false;
}
