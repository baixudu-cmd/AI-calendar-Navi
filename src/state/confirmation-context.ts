// 待确认引用绑定当前业务对象，不能把另一个旧确认误当成本轮授权。
import {createHash} from 'node:crypto';
import type {ShortTermState} from './index.js';
const TOOL_KIND:Record<string,string>={'calendar.confirm_delete':'delete','calendar.confirm_create':'conflict','calendar.confirm_schedule':'schedule'};
// 引用只包含对象摘要和业务名称，不携带凭据或执行能力。
export function confirmationContext(state:ShortTermState){
 const items:Array<{kind:string;ref:string;title:string}>=[];
 const add=(kind:string,value:unknown,title:string)=>{if(value)items.push({kind,ref:'confirm:'+createHash('sha256').update(JSON.stringify([kind,value])).digest('hex').slice(0,24),title});};
 add('memory',state.pending_memory,'待确认长期业务记忆');
 add('delete',state.pending_delete,state.pending_delete?.title||'待删除日程');
 add('conflict',state.pending_conflict,'存在冲突的创建');
 add('schedule',state.pending_schedule,'待确认时段推荐');
 if(state.pending_plan?.status==='draft')add('plan',state.pending_plan.id,'待确认多日规划');
 if(state.pending_clarification?.missing.includes('confirmed'))add('draft',state.pending_clarification.createDraft,state.pending_clarification.createDraft?.title||'待确认草案');
 return items;
}
// 多种确认并存时必须绑定具体对象，确认引用不改变既有工具的执行范围。
export function bindConfirmationCall(value:any,state:ShortTermState){if(value?.toolName==='assistant.confirm_memory'){const target=confirmationContext(state).find(item=>item.kind==='memory');if(!target||value.arguments?.confirmationRef!==target.ref)throw Error('请明确确认当前这条记忆变更。');return value;}const kind=TOOL_KIND[value?.toolName];if(!kind)return value;const args=value.arguments||{},all=confirmationContext(state),target=all.find(item=>item.kind===kind);if(args.confirmationRef!==undefined&&(!target||args.confirmationRef!==target.ref))throw Error('确认对象已变化，请核对当前待确认事项。');if(all.length>1&&args.confirmed===true&&args.confirmationRef===undefined)throw Error('当前有多种待确认事项，请明确指向其中一项，不能默认确认旧删除。');const {confirmationRef,...rest}=args;return {...value,arguments:rest};}
