// 个人资料设置复用原页面DOM组件，导出凭据与关闭预览只留在当前页面内存。
const BLOCKERS={running_account_controls:'正在更新的账户设置',unresolved_device_calendar_writes:'尚需核对的设备日历写入',running_calendar_authorization:'正在确认的日历授权',running_calendar_connection_flow:'正在接入的日历',unresolved_calendar_connection_flow:'尚需核对的日历接入结果',running_conversation:'正在处理的对话',unresolved_requests:'尚需核对的处理结果',unresolved_notifications:'尚需核对的通知',unresolved_calendar_copy:'尚需核对的日历复制',running_calendar_copy:'正在复制的日历',running_model_calls:'正在处理的交代',running_calendar_connection:'正在连接的日历',unresolved_calendar_results:'尚需核对的日历结果',team_owner_transfer:'需要先转交的团队管理权限'};
// 用户只看见实际阻塞事项，不显示租约、凭据或内部执行编号。
export function personalBlockerText(blockers=[]){return blockers.map(item=>(BLOCKERS[item.kind]||'尚需核对的事项')+' '+item.count+'项').join('；');}
// 复用宿主组件以保持现有布局，所有文字仍作为文本节点展示。
export function renderPersonalData(components,view,handlers,state={}){
 if(!view?.available&&!state.personalCloseReceipt&&!state.personalClosed)return null;const {element,section,button,notice}=components,children=[];
 if(state.personalClosed)return section('个人资料',[notice('当前工作区已关闭，已有资料和外部日历会保留。')]);
 if(state.personalCloseReceipt){children.push(notice(state.personalCloseReceipt.status==='not_confirmed'?'目前没有确认关闭，可以重新查看关闭影响。':'关闭结果还需要核对。'));children.push(button('核对关闭结果',handlers.checkPersonalClose));if(state.personalCloseReceipt.status==='not_confirmed')children.push(button('重新查看关闭影响',handlers.previewPersonalClose));return section('个人资料',children);}
 children.push(button('导出资料',handlers.exportPersonalData));
 children.push(element('p',{},'导出聊天、待办、已确认习惯和设置，不包含上游日历内容或附件原文件。'));
 if(state.personalExport?.revocationPending)children.push(notice((state.personalExport.downloaded?'已生成下载文件。':'本次下载没有完成。')+'临时副本的撤销结果还需核对，到期后无法再下载。','error'));
 const preview=state.personalClosePreview;
 if(preview){
  if(preview.blockers?.length){children.push(notice(personalBlockerText(preview.blockers),'error'));children.push(button('重新核对',handlers.previewPersonalClose));}
  children.push(element('p',{},'关闭后，当前工作区会停止处理安排和通知，设备与页面连接会失效。已有资料和外部日历会保留。'));
  children.push(element('label',{},element('span',{},'请输入“关闭当前工作区”'),element('input',{type:'text',value:state.personalConfirmText||'',autoComplete:'off',onInput:event=>handlers.setPersonalConfirmText(event.target.value)})));
  children.push(button('确认关闭',handlers.confirmPersonalClose,{'data-personal-close-confirm':true,disabled:!preview.canClose||state.personalConfirmText!==preview.confirmText}));
  children.push(button('先不关闭',handlers.cancelPersonalClose));
 }else children.push(button('关闭当前工作区',handlers.previewPersonalClose));
 return section('个人资料',children);
}
// 浏览器下载由宿主处理，原始JSON和随机凭据不进入本地存储或业务消息。
export function createPersonalDataController({request,download,checkReceipt,onUpdate=()=>{}}){
 if(checkReceipt!==undefined&&typeof checkReceipt!=='function')throw new TypeError('关闭回执查询端口无效。');
 let epoch=0,state={personalClosePreview:null,personalConfirmText:''};
 // 仅发布当前内存状态，调用方负责原页面的忙碌提示。
 const update=patch=>{state={...state,...patch};onUpdate(state);return state;};
 // 资料生成后立即以当前身份领取，下载失败时撤销本次临时副本。
 async function exportPersonalData(){
  const generation=epoch;let issued;
  try{issued=await request('personal_export_create',{});}catch(error){if(generation!==epoch)return {exported:false,cancelled:true};throw error;}
  if(generation!==epoch)return {exported:false,cancelled:true};let downloaded=false,originalError;
  try{const result=await request('personal_export_download',{exportId:issued.exportId,downloadToken:issued.downloadToken});if(generation!==epoch)return {exported:false,cancelled:true};await download(result);downloaded=true;}catch(error){if(generation!==epoch)return {exported:false,cancelled:true};originalError=error instanceof Error?error:new Error('资料下载没有完成，请重试。');}
  if(generation!==epoch)return {exported:false,cancelled:true};let revocationPending=false;try{await request('personal_export_revoke',{exportId:issued.exportId});}catch{if(generation!==epoch)return {exported:false,cancelled:true};revocationPending=true;}
  if(generation!==epoch)return {exported:false,cancelled:true};update({personalExport:{exportId:issued.exportId,downloaded,revocationPending,expiresAt:issued.expiresAt}});
  if(originalError)throw originalError;return {exported:downloaded,revocationPending};
 }
 // 每次预览都替换原凭据，不能用页面旧选择确认新的关闭范围。
 async function previewPersonalClose(){const generation=epoch;let preview;try{preview=await request('personal_close_preview',{});}catch(error){if(generation!==epoch)return {cancelled:true};throw error;}if(generation!==epoch)return {cancelled:true};update({personalClosePreview:preview,personalConfirmText:'',personalCloseReceipt:null});return preview;}
 // 核对仅使用短期只读票据，确认响应丢失后也不会再次提交关闭。
 async function checkPersonalClose(){
  const generation=epoch,ticket=state.personalCloseReceipt;if(!ticket||!checkReceipt)throw Error('目前没有可核对的关闭回执。');let result;try{result=await checkReceipt({receiptToken:ticket.receiptToken});if(!result||!['not_confirmed','closing','closed_retained'].includes(result.status))throw Error();}catch{if(generation!==epoch)return {cancelled:true};throw Object.assign(Error('关闭结果还需要核对，请点击“核对关闭结果”再试。'),{code:'PERSONAL_CLOSE_UNCERTAIN'});}
  if(generation!==epoch)return {cancelled:true};const safe={status:result.status,dataDisposition:'retained',externalCalendarsDeleted:false,upstreamOAuthRevoked:false};update({personalClosePreview:null,personalConfirmText:'',personalCloseReceipt:result.status==='closed_retained'?null:{...ticket,status:result.status},personalClosed:result.status==='closed_retained'});return safe;
 }
 // 确认前只提交服务器冻结的编号与凭据，不自行重建关闭计划。
 async function confirmPersonalClose(){
  const generation=epoch,preview=state.personalClosePreview;if(!preview||state.personalConfirmText!==preview.confirmText)throw Error('请先查看并确认关闭当前工作区。');let result;
  try{result=await request('personal_close_confirm',{previewId:preview.previewId,confirmationToken:preview.confirmationToken,confirmText:state.personalConfirmText});}
  catch(error){
   if(generation!==epoch)return {cancelled:true};
   if(error?.code==='PERSONAL_CLOSE_PREVIEW_EXPIRED'){update({personalClosePreview:null,personalConfirmText:''});throw error;}
   const uncertain=['REQUEST_UNCERTAIN','NETWORK_FAILED','SESSION_EXPIRED'].includes(error?.code)||error?.name==='AbortError'||error?.status===401;
   if(checkReceipt&&typeof preview.receiptToken==='string'&&(uncertain||error?.code==='PERSONAL_CLOSE_PENDING')){
    update({personalClosePreview:null,personalConfirmText:'',personalCloseReceipt:{receiptToken:preview.receiptToken,receiptExpiresAt:preview.receiptExpiresAt,status:'unverified'}});
    if(uncertain)return checkPersonalClose();
    throw Object.assign(Error('工作区正在关闭，可以核对处理结果。'),{code:'PERSONAL_CLOSE_UNCERTAIN'});
   }
   throw error;
  }
  if(generation!==epoch)return {cancelled:true};update({personalClosePreview:result.status==='blocked'?{...preview,canClose:false,blockers:result.blockers}:null,personalConfirmText:'',personalCloseReceipt:result.status==='closing'&&preview.receiptToken?{receiptToken:preview.receiptToken,receiptExpiresAt:preview.receiptExpiresAt,status:'closing'}:null,personalClosed:result.status==='closed_retained'});return result;
 }
 // 页面离开或身份失效只清当前内存，晚到响应不能重新填入旧凭据。
 const clear=()=>{epoch++;state={personalClosePreview:null,personalConfirmText:'',personalExport:null,personalCloseReceipt:null,personalClosed:false};onUpdate(state);return state;};
 return {clear,checkPersonalClose,exportPersonalData,previewPersonalClose,confirmPersonalClose,setPersonalConfirmText:value=>update({personalConfirmText:value}),cancelPersonalClose:()=>update({personalClosePreview:null,personalConfirmText:''}),state:()=>structuredClone(state)};
}
