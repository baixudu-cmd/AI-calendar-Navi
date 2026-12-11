// 待确认引用绑定当前业务对象，不能把另一个旧确认误当成本轮授权。
import {createHash} from 'node:crypto';
import type {ShortTermState} from './index.js';
import { activeImagePreview } from './image-preview.js';
const TOOL_KIND:Record<string,string>={'calendar.confirm_delete':'delete','calendar.confirm_create':'conflict','calendar.confirm_schedule':'schedule'};
// 引用只包含对象摘要和业务名称，不携带凭据或执行能力。
export function confirmationContext(state:ShortTermState, now?:string){
 const items:Array<{kind:string;ref:string;title:string}>=[];
 const add=(kind:string,value:unknown,title:string)=>{if(value)items.push({kind,ref:'confirm:'+createHash('sha256').update(JSON.stringify([kind,value])).digest('hex').slice(0,24),title});};
 const current = now ? Date.parse(now) : NaN;
 const live = (expiresAt:number) => !Number.isFinite(current) || expiresAt > current;
 if (state.pending_memory && live(state.pending_memory.expiresAt)) add('memory',state.pending_memory,'待确认长期业务记忆');
 add('delete',state.pending_delete,state.pending_delete?.title||'待删除日程');
 add('conflict',state.pending_conflict,'存在冲突的创建');
 add('schedule',state.pending_schedule,'待确认时段推荐');
 if(state.pending_plan?.status==='draft' && live(state.pending_plan.expiresAt))add('plan',state.pending_plan.id,'待确认多日规划');
 const image = activeImagePreview(state, now);
 if (image) add('image', image, image.items.length === 1 ? image.items[0].title : '截图中的日程');
 if(state.pending_clarification?.missing.includes('confirmed'))add('draft',state.pending_clarification.createDraft,state.pending_clarification.createDraft?.title||'待确认草案');
 return items;
}
// 多种确认并存时必须绑定具体对象，确认引用不改变既有工具的执行范围。
export function bindConfirmationCall<T extends {toolName:string;arguments?:Record<string,unknown>}>(
  value:T,state:ShortTermState,now?:string
):Omit<T,'arguments'> & {arguments?:Record<string,unknown>} {
  const all = confirmationContext(state,now);
  const args = value.arguments || {};
  if (value.toolName === 'calendar.confirm_image_preview') {
    const target = all.find(item => item.kind === 'image');
    if (!target || args.confirmationRef !== target.ref) throw Error('当前图片草案已经变化或过期。');
    return value;
  }
  if(value.toolName === 'assistant.confirm_memory'){
    const target = all.find(item => item.kind === 'memory');
    if(!target || args.confirmationRef !== target.ref) throw Error('请明确确认当前这条记忆变更。');
    return value;
  }
  const kind = TOOL_KIND[value.toolName];
  if(!kind) return value;
  const target = all.find(item => item.kind === kind);
  if(args.confirmationRef !== undefined && (!target || args.confirmationRef !== target.ref))
    throw Error('确认对象已变化，请核对当前待确认事项。');
  if(all.length > 1 && args.confirmed === true && args.confirmationRef === undefined)
    throw Error('当前有多种待确认事项，请明确指向其中一项，不能默认确认旧删除。');
  if (kind === 'conflict') {
    if (args.confirmed === true && state.pending_conflict?.alternatives && (!target || args.confirmationRef !== target.ref))
      throw Error('请使用当前冲突预览的引用。');
    return value;
  }
  const {confirmationRef, ...rest} = args;
  return {...value,arguments:rest};
}
