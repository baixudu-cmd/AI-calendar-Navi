// 工作区关闭先展示影响并核对未决执行，随后持久推进访问撤回；默认保留业务资料，不删除外部日历。
import {countSendingAttendees} from '../sync/personal-attendees.mjs';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {normalizeScope} from '../persistence/shared.mjs';
import {personalActor} from './personal-data.mjs';
import {usageOwner} from './usage-owner-contract.mjs';
import {PERSONAL_COLLECTIONS as C,PersonalDataError,personalFields,personalId,personalDigest,personalProof,personalRows,assertPersonalOpenInTransaction} from './personal-contracts.mjs';
const CONFIRM_TEXT='关闭当前工作区';
// 已核对的旧请求只在同会话完整回执中认定，不修改原历史记录或借用另一个会话的同名消息。
function recoveredRequest(operation,sessions){
 const data=operation.data;if(typeof data.conversationId!=='string'||typeof data.messageId!=='string'||!data.messageId)return false;const sessionId='session_'+createHash('sha256').update(JSON.stringify(data.conversationId)).digest('hex'),row=sessions.find(item=>item.id===sessionId&&item.data.conversationId===data.conversationId);if(!row||row.data.migration?.requiresReview)return false;const state=row.data.state||{};if(state.conversation_context?.partial||state.pending_resolution?.status==='uncertain'||['executing','uncertain'].includes(state.pending_plan?.status)||!Array.isArray(state.turn_receipts))return false;const key=createHash('sha256').update(data.messageId).digest('hex'),matched=state.turn_receipts.filter(receipt=>receipt?.messageId===key);return matched.length>0&&matched.every(receipt=>receipt.status==='complete'&&Number.isSafeInteger(receipt.operationCount)&&receipt.operationCount>0&&Number.isSafeInteger(receipt.completedCount)&&receipt.completedCount===receipt.operationCount);
}
// 已发起或无法确定结果的任务必须先核对，不能以注销清掉防重复执行的证据。
export async function personalCloseBlockers(tx,at){
 const sessions=await personalRows(tx,'core_state'),blockers=[];const add=(kind,count)=>{if(count)blockers.push({kind,count});};
 const lease=await tx.get('leases','core');add('running_conversation',lease?.data.until>at?1:0);
 add('unresolved_requests',(await personalRows(tx,'operations')).filter(row=>row.data.status==='processing'||row.data.status==='uncertain'&&!recoveredRequest(row,sessions)).length);
 add('unresolved_notifications',(await personalRows(tx,'deliveries')).filter(row=>['claimed','sending','uncertain'].includes(row.data.status)).length);
 add('running_personal_calendar_sync',await countSendingAttendees(tx,at));
 add('unresolved_calendar_copy',(await personalRows(tx,'calendar-sync-operations')).filter(row=>['inflight','uncertain'].includes(row.data.state)).length);
 add('running_calendar_copy',(await personalRows(tx,'calendar-sync-leases')).filter(row=>row.data.until>at).length);
 add('running_account_controls',(await personalRows(tx,'product_control_receipts')).filter(row=>row.data.state==='processing'&&!['status','usage'].includes(row.data.command)).length);
 add('unresolved_device_calendar_writes',(await personalRows(tx,'personal_calendar_activity')).filter(row=>!['completed','not_written','verified_completed'].includes(row.data.status)).length);
 add('running_calendar_authorization',(await personalRows(tx,'product_calendar_connections')).filter(row=>row.data.status==='claimed'&&row.data.expiresAt>at).length);
 const connections=await personalRows(tx,'portal_connections');add('running_calendar_connection_flow',connections.filter(row=>row.data.status==='exchanging'&&row.data.until>at||row.data.status==='processing'&&row.data.until>at).length);add('unresolved_calendar_connection_flow',connections.filter(row=>row.data.status==='processing'&&(!Number.isSafeInteger(row.data.until)||row.data.until<=at)).length);
 add('running_model_calls',(await tx.get('model_usage_active','current'))?.data.inFlight||0);
 const hosted=await tx.get('hosted_calendar_state','main');add('running_calendar_connection',hosted?.data.leaseUntil>at?1:0);
 let unknown=0;for(const row of sessions){const state=row.data.state||{};if(state.pending_resolution?.status==='uncertain'||['executing','uncertain'].includes(state.pending_plan?.status)||state.turn_receipts?.some(receipt=>receipt.status!=='complete'&&(receipt.updateAndCreateRecovery?.activeIndex!==undefined||receipt.createRecovery?.items?.some(item=>item.attempted&&!item.confirmed)||!receipt.updateAndCreateRecovery&&!receipt.createRecovery)))unknown++;}add('unresolved_calendar_results',unknown);
 return blockers;
}
// 保留规则仅由宿主声明；没有规则时不会承诺删除日期或自动清理资料。
function retentionPolicy(policy){personalFields(policy,['retentionDays','backupRetentionDays']);for(const key of Object.keys(policy))if(!Number.isSafeInteger(policy[key])||policy[key]<1||policy[key]>3650)throw new PersonalDataError('INVALID_PERSONAL_CONFIGURATION','资料保留规则无效。');return {dataRetentionDays:policy.retentionDays??null,backupRetentionDays:policy.backupRetentionDays??null,automaticErasure:false};}
// 关闭后的统一投影明确保留现状，不把撤权写成物理删除。
function publicLifecycle(data,retention){return {status:data?.status||'active',...(data?.closureId?{closureId:data.closureId}:{}),...(data?.closedAt?{closedAt:data.closedAt}:{}),dataDisposition:'retained',externalCalendarsDeleted:false,upstreamOAuthRevoked:false,retention};}
// 身份端口只处理同一scope的访问，不允许网页上传任意清理函数或目标用户。
export function createPersonalLifecycleService({repository,authorize,identityLifecycle,clock=Date.now,previewTtlMs=600000,retention={},recoveryLeaseMs=60000,recoveryOwnerSource,receipt}={}){
 if(!repository?.transaction||!repository?.read||typeof authorize!=='function'||!identityLifecycle?.inspect||!identityLifecycle?.revokeHosted||!identityLifecycle?.revokePortal||!identityLifecycle?.revokeIdentity||typeof clock!=='function'||!Number.isSafeInteger(previewTtlMs)||previewTtlMs<60000||previewTtlMs>1800000||!Number.isSafeInteger(recoveryLeaseMs)||recoveryLeaseMs<1000||recoveryLeaseMs>300000||recoveryOwnerSource&&(typeof recoveryOwnerSource.current!=='function'||typeof recoveryOwnerSource.isStopped!=='function')||receipt!==undefined&&typeof receipt.issue!=='function')throw new PersonalDataError('INVALID_PERSONAL_CONFIGURATION','工作区关闭服务尚未配置。');
 const retained=retentionPolicy(retention);
 // 仅读取当前本人的关闭状态和影响，不把工作区编号当作公开授权。
 async function status(scope,context={}){scope=await personalActor(scope,context,authorize);const row=await repository.read(scope,C.lifecycle,'self');return publicLifecycle(row?.data,retained);}
 // 预览不暂停业务，确认时会重新读取所有阻塞状态，不沿用旧空闲结论。
 async function previewClose(scope,input={},context={}){personalFields(input,[]);scope=await personalActor(scope,context,authorize);const impact=await identityLifecycle.inspect(scope),at=clock(),previewId='close_'+randomUUID(),proof=randomBytes(32).toString('base64url');const result=await repository.transaction(scope,async tx=>{await assertPersonalOpenInTransaction(tx);const blockers=await personalCloseBlockers(tx,at);if(impact.lastTeamOwner)blockers.push({kind:'team_owner_transfer',count:1});const previous=await tx.get(C.previews,'current');await tx.put(C.previews,'current',{previewId,proofHash:personalDigest(proof),createdAt:at,expiresAt:at+previewTtlMs,status:'pending'},{expectedRevision:previous?.revision||0});return {previewId,confirmationToken:proof,expiresAt:at+previewTtlMs,confirmText:CONFIRM_TEXT,blockers,canClose:blockers.length===0,effects:{workspaceOnly:true,accessWillBeRevoked:true,businessDataWillBeDeleted:false,externalCalendarsWillBeDeleted:false,upstreamOAuthWillBeRevoked:false},retention:retained};});return receipt?{...result,...await receipt.issue(scope,{previewId})}:result;}
 // 重启后的宿主可继续同一关闭记录；没有closing标记时本端口绝不启动新关闭。
 async function resumeClose(scope){
  scope=normalizeScope(scope);const snapshot=await repository.read(scope,C.lifecycle,'self');if(!snapshot||!['closing','closed_retained'].includes(snapshot.data.status))throw new PersonalDataError('PERSONAL_CLOSE_NOT_STARTED','当前没有需要继续的关闭记录。');if(snapshot.data.status==='closed_retained')return publicLifecycle(snapshot.data,retained);
  let owner=null,stopped=false;try{if(recoveryOwnerSource){owner=usageOwner(await recoveryOwnerSource.current());if(snapshot.data.recoveryOwner&&snapshot.data.recoveryUntil>clock())stopped=await recoveryOwnerSource.isStopped(usageOwner(snapshot.data.recoveryOwner))===true;}}catch{throw new PersonalDataError('PERSONAL_CLOSE_PENDING','工作区已暂停，关闭恢复还需要核对，原资料已保留。');}
  const claim=await repository.transaction(scope,async tx=>{const row=await tx.get(C.lifecycle,'self');if(row?.data.status==='closed_retained')return {complete:row.data};if(!row||row.data.status!=='closing'||row.data.closureId!==snapshot.data.closureId)throw new PersonalDataError('PERSONAL_CLOSE_CONFLICT','关闭进度需要先核对。');if(row.data.recoveryUntil>clock()&&!(stopped&&row.revision===snapshot.revision))return {busy:row.data};const generation=(row.data.recoveryGeneration||0)+1;if(!Number.isSafeInteger(generation))throw new PersonalDataError('PERSONAL_CLOSE_CONFLICT','关闭进度需要先核对。');await tx.put(C.lifecycle,'self',{...row.data,recoveryGeneration:generation,recoveryUntil:clock()+recoveryLeaseMs,...(owner?{recoveryOwner:owner}:{})},{expectedRevision:row.revision});return {generation,closureId:row.data.closureId};});
  if(claim.complete)return publicLifecycle(claim.complete,retained);if(claim.busy)return {...publicLifecycle(claim.busy,retained),recoveryInProgress:true};
  // 每个本地撤权阶段都核对同一代际，超期的旧执行者不能推进新恢复记录。
  const checkpoint=async()=>repository.transaction(scope,async tx=>{const row=await tx.get(C.lifecycle,'self');if(!row||row.data.status!=='closing'||row.data.closureId!==claim.closureId||row.data.recoveryGeneration!==claim.generation||row.data.recoveryUntil<=clock())throw new PersonalDataError('PERSONAL_CLOSE_GENERATION_CHANGED','关闭恢复资格已变化。');await tx.put(C.lifecycle,'self',{...row.data,recoveryUntil:clock()+recoveryLeaseMs},{expectedRevision:row.revision});});
  try{
   await checkpoint();await identityLifecycle.revokeHosted(scope);
   await checkpoint();await identityLifecycle.revokePortal(scope);
   await checkpoint();await identityLifecycle.revokeIdentity(scope,claim.closureId);
   await repository.transaction(scope,async tx=>{const row=await tx.get(C.lifecycle,'self');if(row?.data.closureId===claim.closureId&&row.data.status==='closed_retained')return;if(!row||row.data.closureId!==claim.closureId||row.data.status!=='closing'||row.data.recoveryGeneration!==claim.generation||row.data.recoveryUntil<=clock())throw new PersonalDataError('PERSONAL_CLOSE_CONFLICT','关闭进度需要先核对。');for(const item of await personalRows(tx,C.exports,{maxRows:200}))if(item.data.status==='available')await tx.put(C.exports,item.id,{...item.data,status:'revoked',content:null,proofHash:null,revokedAt:clock()},{expectedRevision:item.revision});await tx.put(C.lifecycle,'self',{...row.data,status:'closed_retained',closedAt:clock(),accessRevoked:true,recoveryUntil:0},{expectedRevision:row.revision});});
  }catch{
   const latest=await repository.read(scope,C.lifecycle,'self');if(latest?.data.closureId===claim.closureId&&latest.data.status==='closed_retained')return publicLifecycle(latest.data,retained);
   try{await repository.transaction(scope,async tx=>{const row=await tx.get(C.lifecycle,'self');if(row?.data.status==='closing'&&row.data.closureId===claim.closureId&&row.data.recoveryGeneration===claim.generation)await tx.put(C.lifecycle,'self',{...row.data,recoveryUntil:0,lastErrorCode:'PERSONAL_CLOSE_RECOVERY_PENDING'},{expectedRevision:row.revision});});}catch{/* 进度写回失败时保持未知，下一宿主按原代际和退出证明核对。 */}
   throw new PersonalDataError('PERSONAL_CLOSE_PENDING','工作区已暂停，访问撤回还在处理，原资料和执行记录已保留。');
  }
  return publicLifecycle((await repository.read(scope,C.lifecycle,'self')).data,retained);
 }
 // 明确确认在个人事务内冻结关闭资格，新请求与恢复操作需使用同一生命周期守卫。
 async function confirmClose(scope,input,context={}){personalFields(input,['previewId','confirmationToken','confirmText']);scope=await personalActor(scope,context,authorize);const id=personalId(input.previewId,'close');if(input.confirmText!==CONFIRM_TEXT)throw new PersonalDataError('PERSONAL_CONFIRMATION_REQUIRED','请确认关闭当前工作区。');const impact=await identityLifecycle.inspect(scope),at=clock();
  const result=await repository.transaction(scope,async tx=>{const lifecycle=await tx.get(C.lifecycle,'self');if(lifecycle?.data.status==='closing'&&lifecycle.data.closureId===id)return {started:true};await assertPersonalOpenInTransaction(tx);const preview=await tx.get(C.previews,'current');if(!preview||preview.data.previewId!==id||preview.data.status!=='pending'||preview.data.expiresAt<=at||!personalProof(input.confirmationToken,preview.data.proofHash))throw new PersonalDataError('PERSONAL_CLOSE_PREVIEW_EXPIRED','关闭预览已失效，请重新查看。');const blockers=await personalCloseBlockers(tx,at);if(impact.lastTeamOwner)blockers.push({kind:'team_owner_transfer',count:1});if(blockers.length)return {started:false,blockers};const account=await tx.get('product_account','self');await tx.put('product_account','self',{...account?.data,status:'paused',updatedAt:at},{expectedRevision:account?.revision||0});await tx.put(C.previews,'current',{...preview.data,status:'consumed',consumedAt:at,proofHash:null},{expectedRevision:preview.revision});await tx.put(C.lifecycle,'self',{status:'closing',closureId:id,startedAt:at,retention:retained},{expectedRevision:lifecycle?.revision||0});return {started:true};});
  if(!result.started)return {status:'blocked',blockers:result.blockers,dataDisposition:'retained',externalCalendarsDeleted:false,retention:retained};return resumeClose(scope);
 }
 return {status,previewClose,confirmClose,resumeClose,policy:()=>({previewTtlMs,confirmText:CONFIRM_TEXT,retention:retained})};
}
