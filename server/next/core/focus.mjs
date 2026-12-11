// 微信范围模式跟随个人会话保存；模型理解业务，执行器在提交前检查模式限制。
import {createHash} from 'node:crypto';
const MODES={all:'日程模式',todo:'待办模式',memory:'习惯模式',discuss:'讨论模式'};
const COMMANDS=new Map([
 ['/navi focus',{kind:'get'}],['查看当前模式',{kind:'get'}],
 ['/navi focus all',{kind:'set',mode:'all'}],['恢复日程模式',{kind:'set',mode:'all'}],
 ['/navi focus todo',{kind:'set',mode:'todo'}],['只整理待办',{kind:'set',mode:'todo'}],
 ['/navi focus memory',{kind:'set',mode:'memory'}],['只记习惯',{kind:'set',mode:'memory'}],
 ['/navi focus discuss',{kind:'set',mode:'discuss'}],['只讨论方案',{kind:'set',mode:'discuss'}],
]);
const READ_ACTIONS=new Set(['list_events','review_agenda','analyze_schedule','status_overview','settings_summary','conversation_reply','compare_availability','draft_availability_message','scope_decline','clarify','dismiss_context']);
// 固定设置指令不会把含有这些词的普通安排识别成切换模式。
export function focusCommand(text){return typeof text==='string'?COMMANDS.get(text.trim()):undefined;}
// 会话编号只进入摘要，避免把自由文本用作存储路径。
export function focusRecordId(conversationId){return 'focus_'+createHash('sha256').update(conversationId).digest('hex');}
// 损坏的模式不能悄悄放开写权限。
export function normalizedFocus(value){
 if(value===undefined)return {mode:'all',revision:0};
 if(!value||!Object.hasOwn(MODES,value.mode)||!Number.isSafeInteger(value.revision)||value.revision<1)throw Object.assign(Error('当前模式需要核对，尚未提交改动。'),{code:'FOCUS_STATE_INVALID'});
 return {mode:value.mode,revision:value.revision};
}
// 读取只针对当前已验证个人的会话，不读取其他渠道的工作区。
export async function readFocus(repository,scope,conversationId){return normalizedFocus((await repository.read(scope,'conversation_settings',focusRecordId(conversationId)))?.data);}
// 设置与消息最终回执在同一事务提交，重放旧消息不会改回旧模式。
export async function applyFocusCommand(tx,conversationId,command,now){
 const id=focusRecordId(conversationId),record=await tx.get('conversation_settings',id);
 let focus;try{focus=normalizedFocus(record?.data);}catch(error){if(command.kind!=='set')throw error;focus={mode:'all',revision:0};}
 if(command.kind==='set'){
  if(!Object.hasOwn(MODES,command.mode))throw Error('没有这个日程范围模式。');
  focus={mode:command.mode,revision:focus.revision+1};
  await tx.put('conversation_settings',id,{...focus,updatedAt:now},{expectedRevision:record?.revision||0});
 }
 const explanation={all:'我会继续处理日程、待办和习惯。',todo:'之后的消息我先按待办整理，不写入日历。',memory:'之后我先帮你整理和确认习惯，不写入日历。',discuss:'之后我先和你讨论安排，不提交日历或保存待办、习惯。'};
 return {focus,reply:command.kind==='get'?'当前是'+MODES[focus.mode]+'。':'已切到'+MODES[focus.mode]+'。'+explanation[focus.mode]+(focus.mode==='all'?'':'你发“恢复日程模式”就能切回，刚才的上下文会保留。')};
}
// 每项组合都检查；不能只执行允许的一半而静默遗漏其余交代。
export function focusAllowsAction(focus,action){
 if(focus.mode==='all')return true;
 if(!action||typeof action.type!=='string')return false;
 if(action.type==='compose_turn')return Array.isArray(action.actions)&&action.actions.every(item=>focusAllowsAction(focus,item));
 if(action.type==='calendar_duration_selection')return action.selector?.operation==='read';
 if(READ_ACTIONS.has(action.type))return true;
 if(['confirm_schedule','confirm_plan','confirm_create','confirm_delete','confirm_memory'].includes(action.type)&&action.confirmed===false)return true;
 if(action.type==='manage_todos'&&['list','list_shelved'].includes(action.operation))return true;
 if(action.type==='manage_memory'&&action.operation==='list')return true;
 if(focus.mode==='todo')return action.type==='remember_todo'?action.autoSchedule!==true:action.type==='manage_todos';
 if(focus.mode==='memory')return ['manage_memory','confirm_memory'].includes(action.type);
 if(focus.mode==='discuss')return action.type==='plan_range'||action.type==='propose_schedule'&&action.autoCreate!==true;
 return false;
}
// 当前模式限制会明确说明，原交代和既有追问继续保留。
export function focusRestrictionReply(focus,operation){const detail={calendar_reminder:'这条还没有设提醒。',calendar_write:'我没有写入日历。',todo_write:'这条还没有保存或修改待办。',memory_write:'这条习惯还没有保存。'}[operation];if(detail)return '当前是'+MODES[focus.mode]+'，'+detail+'你发“恢复日程模式”后，我再接着处理；原交代还在。';return '当前是'+MODES[focus.mode]+'，这条交代还涉及其他操作，我没有提交。原交代和上下文都还在；你发“恢复日程模式”后，我可以接着处理。';}
// 解释操作范围，不允许模式扩展服务器管理或无关闲聊权限。
export function focusInstructions(focus){
 if(focus.mode==='all')return '';
 return '\n当前个人会话处于'+MODES[focus.mode]+'。'+({todo:'只整理待办，remember_todo必须autoSchedule:false；不新建、修改、删除日历，也不提交排程确认。',memory:'只查看、预览和确认用户的日程习惯，不改变日历和待办。',discuss:'只读取与讨论安排，可以展示未确认规划；不提交日历写入，不保存待办或长期习惯。'}[focus.mode])+'保留已有上下文；本轮跨出当前范围时选择assistant.scope_decline并填focusOperation（calendar_write/calendar_reminder/todo_write/memory_write），由服务器明确说明没有执行。不能用status_overview只列待办来回避尚未执行的交代；本轮跨出当前范围时说明限制及“恢复日程模式”的切换方式，不静默执行其中一半。模式不能授权服务器管理、凭据操作或无关聊天。';
}
// 日历适配器再次阻止写入，旧方案和异常退路也不能绕过本轮范围。
export function assertFocusCalendarWrite(focus){if(focus.mode!=='all')throw Object.assign(Error(focusRestrictionReply(focus)),{code:'FOCUS_WRITE_BLOCKED'});}
