// 待办更新回执只描述已保存对象中的本轮字段，不按请求参数补造缺失结果。
import type {SeedLiteItem} from '../seed-lite/index.js';
import {formatSeedLiteReminderTime,isSeedLiteReminder} from '../seed-lite/index.js';
import type {TodoPatch} from '../contract/index.js';
import { naturalDateLabel, type CalendarEventFormatOptions } from '../reply/event-format.js';
import { formatTodoReminderMoment } from './todo-receipt.js';

type TodoUpdateReplyOptions = CalendarEventFormatOptions & { scheduled?: ReadonlyMap<string, string> };
// 完整待办快照以字段缺省表示清除，来源未返回目标对象时保持结果待核对。
export function formatTodoUpdateReply(before:SeedLiteItem[],saved:SeedLiteItem[],patch:TodoPatch,options:TodoUpdateReplyOptions={}):string{
 let incomplete=false;
 const details=before.map(original=>{
  const item=saved.find(candidate=>candidate.seedId===original.seedId);
  if(!item){incomplete=true;return options.presentation === 'wechat' ? `我没能核对「${original.title}」刚才的改动。回“查看待办”可以看看目前的记录。` : original.title+'：没有读到更新后的事项，修改结果还需核对。';}
  const changes:string[]=[],unknown:string[]=[];
  const field=(requested:boolean,verified:boolean,label:string,description:string)=>{if(!requested)return;if(verified)changes.push(description);else unknown.push(label);};
  field(patch.title!==undefined,item.title===patch.title?.trim(),'标题','标题改为“'+item.title+'”');
  field(patch.targetDate!==undefined,item.targetDate===patch.targetDate,'处理日期','处理日期改为'+item.targetDate);
  field(patch.deadline!==undefined,patch.deadline===null?item.deadline===undefined:item.deadline===patch.deadline,'截止日期',patch.deadline===null?'已清除截止日期':'截止日期改为'+item.deadline);
  field(patch.durationMinutes!==undefined,item.durationMinutes===patch.durationMinutes,'用时','用时改为'+item.durationMinutes+'分钟');
  field(patch.notes!==undefined,patch.notes===''?item.notes===undefined||item.notes==='':item.notes===patch.notes,'备注',patch.notes===''?'已清空备注':'备注改为“'+item.notes+'”');
  field(patch.preferredWindow!==undefined,patch.preferredWindow===null?item.preferredWindow===undefined:item.preferredWindow===patch.preferredWindow,'时段限制',patch.preferredWindow===null?'已解除时段限制':'时段改为'+({morning:'上午',afternoon:'下午',evening:'晚上'}[item.preferredWindow!]||''));
  field(patch.priority!==undefined,item.priority===patch.priority,'优先级','优先级改为'+({1:'高',2:'普通',3:'低'}[item.priority!]||''));
  field(patch.splitAllowed!==undefined,item.splitAllowed===patch.splitAllowed,'拆分限制',item.splitAllowed?'允许拆分':'保持整项安排');
  field(patch.minBlockMinutes!==undefined,item.minBlockMinutes===patch.minBlockMinutes,'最小分段','每段至少'+item.minBlockMinutes+'分钟');
  field(patch.reminderAt!==undefined&&!patch.clearReminder,item.reminderAt===patch.reminderAt,'提醒时间','提醒时间改为'+item.reminderAt);
  field(patch.clearReminder===true,!isSeedLiteReminder(item),'关闭提醒','已关闭提醒');
  if(unknown.length)incomplete=true;
  if(options.presentation==='wechat') return formatWechatTodoUpdate(item, patch, options, unknown);
  const meta=[item.targetDate,formatSeedLiteReminderTime(item)?'提醒：'+formatSeedLiteReminderTime(item):''].filter(Boolean).join('，');
  return (patch.title!==undefined?original.title:item.title)+(meta?'（'+meta+'）':'')+(changes.length?'：'+changes.join('；'):'')+(unknown.length?'；'+unknown.join('、')+'的修改结果还未核对。':'');
 });
 if(options.presentation==='wechat') return details.join('\n');
 const justClear=patch.clearReminder===true&&Object.keys(patch).every(key=>key==='clearReminder');
 if(justClear&&before.every(original=>{const item=saved.find(candidate=>candidate.seedId===original.seedId);return !!item&&!isSeedLiteReminder(item);}))return '已关闭提醒：'+before.map(original=>saved.find(item=>item.seedId===original.seedId)!.title).join('、')+'\n事项还在待推进。';
 return (incomplete?'待办更新结果：':'已更新待推进：')+details.join('\n');
}

// 微信回执只说本轮实际改了什么，预约提醒必须拿到投递时间。
function formatWechatTodoUpdate(item: SeedLiteItem, patch: TodoPatch, options: TodoUpdateReplyOptions, unknown: string[]): string {
  const title = `「${item.title}」`;
  if (unknown.length) return `${title}的${unknown.join('、')}还没核对上。回“查看待办”可以看看现在的记录。`;
  if (patch.clearReminder === true) return `好，${title}不再提醒，这件事还留着。`;
  if (patch.reminderAt) {
    const when = formatTodoReminderMoment(options.scheduled?.get(item.seedId), options);
    return when ? `好，改到${when}提醒你${item.title}。` : `${title}已更新，微信提醒没设上。`;
  }
  if (patch.targetDate && item.targetDate) return `好，${title}挪到${naturalDateLabel(item.targetDate, options).split('（')[0]}。`;
  if (typeof patch.deadline === 'string' && item.deadline) return `记下了，${title}要在${naturalDateLabel(item.deadline, options).split('（')[0]}前完成。`;
  if (patch.title) return `好，改成${title}了。`;
  return `好，${title}改好了。`;
}
