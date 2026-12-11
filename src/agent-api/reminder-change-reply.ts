// 提醒回执只描述已成功保存的微信设置，不把参数请求或队列保存说成通知送达。
import type {CalendarAction} from '../contract/index.js';

// 只有实际日历修改及提醒同步都成功，才确认这一场的明确提醒变化。
export function reminderChangeReply(action:CalendarAction,verified:boolean):string|undefined{
 if(!verified||action.type!=='update_event')return;
 const patch=action.patch;
 if(patch.reminderAtStart===true)return '已记录这场日程的到点提醒。';
 if(patch.reminderMinutes===0)return '已关闭这场日程的微信提前提醒，日程保留。';
 if(patch.reminderMinutes!==undefined){const minutes=Array.isArray(patch.reminderMinutes)?patch.reminderMinutes:[patch.reminderMinutes];return '已记录这场日程的微信提醒：提前'+minutes.join('、')+'分钟。';}
}
