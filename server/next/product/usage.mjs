// 个人模型调用预算与结算共用仓库事务；未知计数继续占用预留，不按零费用处理。
import {normalizeScope} from '../persistence/shared.mjs';
import {UsageError,callKey,count,modelName,errorCode,usageWindow,extractUsage,estimateCost,exact,same} from './usage-contracts.mjs';
import {modelSourceRef} from './source-contracts.mjs';
import {usageOwner,managedIds,finishActive,MAX_MANAGED_CALLS} from './usage-owner-contract.mjs';
export {UsageError,extractUsage} from './usage-contracts.mjs';
const CALLS='model_usage_calls',BUDGETS='model_usage_budgets',ACTIVE='model_usage_active';
// 累加前核对精确范围，不能静默溢出或形成负数。
function plus(a,b){const result=a+b;if(!Number.isSafeInteger(result)||result<0)throw new UsageError('USAGE_COUNTER_OVERFLOW','模型用量需要核对。');return result;}
// 每个周期仅保存计数与配置货币估算，不保存用户原话。
function emptyBudget(window){return {...window,reservedTokens:0,usedTokens:0,reservedCalls:0,usedCalls:0,successfulCalls:0,failedCalls:0,unknownUsageCalls:0,unknownCostCalls:0,durationMs:0,costByCurrency:{}};}
// 所有方法都需要宿主传入已认证scope；此服务不发放模型账户权限。
export function createUsageService({repository,clock=Date.now,policyFor,priceFor=async()=>null,ownerSource}={}){
 if(!repository?.transaction||!repository?.read||typeof policyFor!=='function'||typeof clock!=='function'||typeof priceFor!=='function')throw new UsageError('MISSING_USAGE_PORT','模型用量需要仓库、个人策略和时钟。');
 if(ownerSource&&(typeof ownerSource.current!=='function'||typeof ownerSource.isStopped!=='function'))throw new UsageError('MISSING_USAGE_OWNER_PORT','调用恢复需要可信进程证明。');
 // 周期策略每次重新读取，撤销或调整额度后不沿用旧授权。
 async function policy(scope){const value=await policyFor(scope);if(!value||typeof value!=='object')throw new UsageError('USAGE_NOT_ENABLED','此用户尚未开通模型用量。');return value;}
 // 预留与个人并发计数在同一个scope事务内提交，重复编号不重复扣额度。
 async function reserve(scope,input){
  scope=normalizeScope(scope);exact(input,['callId','model','reserveTokens','source','subjectHash']);const source=input.source===undefined?undefined:modelSourceRef(input.source),subjectHash=input.subjectHash;if(subjectHash!==undefined&&(typeof subjectHash!=='string'||!/^[a-f0-9]{64}$/.test(subjectHash)))throw new UsageError('INVALID_USAGE_SUBJECT','模型调用归属摘要无效。');const id=callKey(input.callId),model=modelName(input.model),reserveTokens=count(input.reserveTokens,'预留token数'),at=clock(),configured=await policy(scope),window=usageWindow(configured,at);
  if(configured.tokenLimit!==undefined&&!reserveTokens)throw new UsageError('RESERVATION_REQUIRED','启用token额度时需要有效调用预留。');
  const owner=ownerSource?usageOwner(await ownerSource.current()):null;if(owner)await recoverInterrupted(scope);
  return repository.transaction(scope,async tx=>{
   const existing=await tx.get(CALLS,id);
   if(existing){if(existing.data.model!==model||existing.data.reserveTokens!==reserveTokens||!same(existing.data.source,source)||existing.data.subjectHash!==subjectHash)throw new UsageError('USAGE_CALL_CONFLICT','同一模型调用编号对应的内容已变化。');return {created:false,call:existing.data};}
   const row=await tx.get(BUDGETS,window.id),budget=row?.data||emptyBudget(window),active=await tx.get(ACTIVE,'current'),inFlight=active?.data.inFlight||0;
   if(configured.callLimit!==undefined&&plus(budget.usedCalls,budget.reservedCalls)>=configured.callLimit)throw new UsageError('MODEL_CALL_QUOTA_EXCEEDED','本周期的模型调用额度已用完。');
   if(configured.tokenLimit!==undefined&&plus(plus(budget.usedTokens,budget.reservedTokens),reserveTokens)>configured.tokenLimit)throw new UsageError('MODEL_TOKEN_QUOTA_EXCEEDED','本周期剩余模型额度不足。');
   if(configured.maxConcurrentCalls!==undefined&&inFlight>=configured.maxConcurrentCalls)throw new UsageError('MODEL_CONCURRENCY_EXCEEDED','当前正在处理的模型请求较多。');
   const ids=managedIds(active?.data);if(owner&&ids.length>=MAX_MANAGED_CALLS)throw new UsageError('USAGE_ACTIVE_INDEX_FULL','模型在途记录需要核对。');
   const call={version:1,id,windowId:window.id,model,reserveTokens,state:'reserved',reservedAt:new Date(at).toISOString(),...(source?{source}:{}),...(subjectHash?{subjectHash}:{}),...(owner?{owner,phase:'prepared'}:{})};
   await tx.put(BUDGETS,window.id,{...budget,reservedTokens:plus(budget.reservedTokens,reserveTokens),reservedCalls:plus(budget.reservedCalls,1)},{expectedRevision:row?.revision||0});
   await tx.put(ACTIVE,'current',{...active?.data,inFlight:plus(inFlight,1),...(owner?{managedCallIds:[...ids,id]}:{})},{expectedRevision:active?.revision||0});await tx.put(CALLS,id,call,{expectedRevision:0});return {created:true,call};
  });
 }
 // 外部请求开始前持久标记，拒绝复用已恢复或属于其他进程的预留。
 async function start(scope,input){
  scope=normalizeScope(scope);exact(input,['callId']);const id=callKey(input.callId),owner=ownerSource?usageOwner(await ownerSource.current()):null;
  return repository.transaction(scope,async tx=>{
   const row=await tx.get(CALLS,id);if(!row)throw new UsageError('USAGE_CALL_NOT_FOUND','没有找到本次模型调用预留。');
   if(row.data.state!=='reserved')throw new UsageError('USAGE_ALREADY_SETTLED','本次调用已结束，未重复提交。');
   if(row.data.owner&&(!owner||!same(usageOwner(row.data.owner),owner)))throw new UsageError('USAGE_OWNER_MISMATCH','本次调用不属于当前进程。');
   if(row.data.phase==='started')throw new UsageError('USAGE_CALL_ALREADY_STARTED','本次模型调用已经开始。');
   if(row.data.owner&&row.data.phase!=='prepared')throw new UsageError('USAGE_STATE_INCOMPLETE','模型调用阶段需要核对。');
   const stored={...row.data,phase:'started',startedAt:new Date(clock()).toISOString()};await tx.put(CALLS,id,stored,{expectedRevision:row.revision});return stored;
  });
 }
 // 只检查本人有界索引，不按年龄清理；供应商调用过的未知用量继续占用预算。
 async function recoverInterrupted(scope){
  scope=normalizeScope(scope);if(!ownerSource)return {released:0,unknown:0};
  const active=await repository.read(scope,ACTIVE,'current'),recovered={released:0,unknown:0},checked=new Map();
  for(const id of managedIds(active?.data)){
   const candidate=await repository.read(scope,CALLS,id);if(!candidate||candidate.data.state!=='reserved'||!candidate.data.owner)continue;
   const owner=usageOwner(candidate.data.owner),key=JSON.stringify(owner);
   if(!checked.has(key))checked.set(key,await ownerSource.isStopped(owner));if(checked.get(key)!==true)continue;
   const kind=await repository.transaction(scope,async tx=>{
    const call=await tx.get(CALLS,id);if(!call||call.revision!==candidate.revision||call.data.state!=='reserved')return null;
    const row=await tx.get(BUDGETS,call.data.windowId),current=await tx.get(ACTIVE,'current');if(!row||!current||!managedIds(current.data).includes(id))throw new UsageError('USAGE_STATE_INCOMPLETE','模型用量资料需要核对。');
    const beforeStart=call.data.phase==='prepared',at=new Date(clock()).toISOString(),budget={...row.data,reservedCalls:plus(row.data.reservedCalls,-1)};
    let stored;
    if(beforeStart){budget.reservedTokens=plus(budget.reservedTokens,-call.data.reserveTokens);stored={...call.data,state:'released',reason:'owner_stopped_before_start',releasedAt:at};}
    else{budget.usedCalls=plus(budget.usedCalls,1);budget.failedCalls=plus(budget.failedCalls,1);budget.unknownUsageCalls=plus(budget.unknownUsageCalls,1);budget.unknownCostCalls=plus(budget.unknownCostCalls,1);stored={...call.data,state:'settled',settledAt:at,result:{outcome:'failed',durationMs:0,errorCode:'MODEL_PROCESS_INTERRUPTED',usage:null,actualModel:null,cost:estimateCost(null,null),priceUnavailable:false},overReservation:false};}
    stored.recovery={reason:beforeStart?'owner_stopped_before_start':'owner_stopped_after_possible_start',at,durationKnown:false};
    await tx.put(BUDGETS,row.id,budget,{expectedRevision:row.revision});await tx.put(ACTIVE,'current',finishActive(current.data,id,plus(current.data.inFlight,-1)),{expectedRevision:current.revision});await tx.put(CALLS,id,stored,{expectedRevision:call.revision});return beforeStart?'released':'unknown';
   });if(kind)recovered[kind]++;
  }return recovered;
 }
 // 供应商实际计数必须通过原始usage字段提取，未知或不一致仍明确记录为未知。
 async function accounting(input){
  const usage=extractUsage(input.usage),actualModel=input.actualModel===undefined?null:modelName(input.actualModel);
  let cost=estimateCost(null,null),priceUnavailable=false;if(usage&&actualModel)try{cost=estimateCost(usage,await priceFor(actualModel));}catch{priceUnavailable=true;}
  return {usage,actualModel,cost,priceUnavailable};
 }
 // 首次结算只记一次；没有计数时保留token预留，调用次数和耗时仍记录实际结果。
 async function settle(scope,input){
  scope=normalizeScope(scope);exact(input,['callId','outcome','actualModel','usage','durationMs','errorCode']);const id=callKey(input.callId);
  if(!['succeeded','failed'].includes(input.outcome))throw new UsageError('INVALID_CALL_OUTCOME','模型调用结果无效。');
  const durationMs=count(input.durationMs,'耗时'),code=errorCode(input.errorCode),result=await accounting(input),signature={outcome:input.outcome,durationMs,errorCode:code,...result};
  return repository.transaction(scope,async tx=>{
   const call=await tx.get(CALLS,id);if(!call)throw new UsageError('USAGE_CALL_NOT_FOUND','没有找到本次模型调用预留。');
   if(call.data.state!=='reserved'){if(call.data.state==='settled'&&same(Object.fromEntries(['outcome','durationMs','errorCode','usage','actualModel'].map(key=>[key,call.data.result[key]])),Object.fromEntries(['outcome','durationMs','errorCode','usage','actualModel'].map(key=>[key,signature[key]]))))return call.data;throw new UsageError('USAGE_ALREADY_SETTLED','本次调用已结束，请先核对原记录。');}
   const row=await tx.get(BUDGETS,call.data.windowId),active=await tx.get(ACTIVE,'current');if(!row||!active)throw new UsageError('USAGE_STATE_INCOMPLETE','模型用量资料需要核对。');
   const budget={...row.data,costByCurrency:{...row.data.costByCurrency}};
   budget.reservedCalls=plus(budget.reservedCalls,-1);budget.usedCalls=plus(budget.usedCalls,1);budget.durationMs=plus(budget.durationMs,durationMs);
   budget[input.outcome==='succeeded'?'successfulCalls':'failedCalls']=plus(budget[input.outcome==='succeeded'?'successfulCalls':'failedCalls'],1);
   if(result.usage){budget.reservedTokens=plus(budget.reservedTokens,-call.data.reserveTokens);budget.usedTokens=plus(budget.usedTokens,result.usage.totalTokens);}else budget.unknownUsageCalls=plus(budget.unknownUsageCalls,1);
   if(result.cost.status==='estimated')budget.costByCurrency[result.cost.currency]=plus(budget.costByCurrency[result.cost.currency]||0,result.cost.estimatedMicros);else budget.unknownCostCalls=plus(budget.unknownCostCalls,1);
   const stored={...call.data,state:'settled',settledAt:new Date(clock()).toISOString(),result:signature,overReservation:Boolean(result.usage&&result.usage.totalTokens>call.data.reserveTokens)};
   await tx.put(BUDGETS,row.id,budget,{expectedRevision:row.revision});await tx.put(ACTIVE,'current',finishActive(active.data,id,plus(active.data.inFlight,-1)),{expectedRevision:active.revision});await tx.put(CALLS,id,stored,{expectedRevision:call.revision});return stored;
  });
 }
 // 仅用于宿主确认尚未调用供应商的情况；超时、断网及未知响应不能调用释放。
 async function release(scope,input){
  scope=normalizeScope(scope);exact(input,['callId','reason']);const id=callKey(input.callId);if(!['aborted_before_start','authorization_denied_before_start','host_cancelled_before_start'].includes(input.reason))throw new UsageError('INVALID_RELEASE_REASON','需要确认调用尚未开始。');
  return repository.transaction(scope,async tx=>{const call=await tx.get(CALLS,id);if(!call)throw new UsageError('USAGE_CALL_NOT_FOUND','没有找到本次模型调用预留。');if(call.data.state==='released'){if(call.data.reason!==input.reason)throw new UsageError('USAGE_CALL_CONFLICT','释放原因与原记录不同。');return call.data;}if(call.data.state!=='reserved')throw new UsageError('USAGE_ALREADY_SETTLED','已尝试的调用不能直接释放未知用量。');
   if(call.data.phase==='started'||call.data.owner&&call.data.phase!=='prepared')throw new UsageError('USAGE_CALL_ALREADY_STARTED','已尝试的调用不能直接释放未知用量。');
   const row=await tx.get(BUDGETS,call.data.windowId),active=await tx.get(ACTIVE,'current');if(!row||!active)throw new UsageError('USAGE_STATE_INCOMPLETE','模型用量资料需要核对。');
   await tx.put(BUDGETS,row.id,{...row.data,reservedTokens:plus(row.data.reservedTokens,-call.data.reserveTokens),reservedCalls:plus(row.data.reservedCalls,-1)},{expectedRevision:row.revision});await tx.put(ACTIVE,'current',finishActive(active.data,id,plus(active.data.inFlight,-1)),{expectedRevision:active.revision});const stored={...call.data,state:'released',reason:input.reason,releasedAt:new Date(clock()).toISOString()};await tx.put(CALLS,id,stored,{expectedRevision:call.revision});return stored;
  });
 }
 // 宿主核对供应商记录后补齐未知计数，证明编号用于审计，不代表本模块替宿主核验证据。
 async function reconcile(scope,input){
  scope=normalizeScope(scope);exact(input,['callId','actualModel','usage','proofId']);const id=callKey(input.callId),proofId=callKey(input.proofId),result=await accounting(input);if(!result.usage)throw new UsageError('ACTUAL_USAGE_REQUIRED','核对需要供应商实际token计数。');
  return repository.transaction(scope,async tx=>{const call=await tx.get(CALLS,id);if(!call||call.data.state!=='settled')throw new UsageError('USAGE_CALL_NOT_SETTLED','请先记录本次模型调用结果。');if(call.data.result.usage){if(call.data.reconciliation?.proofId===proofId&&same(call.data.result.usage,result.usage)&&call.data.result.actualModel===result.actualModel)return call.data;throw new UsageError('USAGE_ALREADY_KNOWN','已有实际用量，不能用新记录覆盖。');}
   const row=await tx.get(BUDGETS,call.data.windowId);if(!row)throw new UsageError('USAGE_STATE_INCOMPLETE','模型用量资料需要核对。');const budget={...row.data,costByCurrency:{...row.data.costByCurrency},reservedTokens:plus(row.data.reservedTokens,-call.data.reserveTokens),usedTokens:plus(row.data.usedTokens,result.usage.totalTokens),unknownUsageCalls:plus(row.data.unknownUsageCalls,-1)};
   if(result.cost.status==='estimated'){budget.unknownCostCalls=plus(budget.unknownCostCalls,-1);budget.costByCurrency[result.cost.currency]=plus(budget.costByCurrency[result.cost.currency]||0,result.cost.estimatedMicros);}
   const stored={...call.data,result:{...call.data.result,...result},overReservation:result.usage.totalTokens>call.data.reserveTokens,reconciliation:{proofId,at:new Date(clock()).toISOString()}};await tx.put(BUDGETS,row.id,budget,{expectedRevision:row.revision});await tx.put(CALLS,id,stored,{expectedRevision:call.revision});return stored;
  });
 }
 // 查看当前周期计数，即使策略暂停也能看见此前用量；暂停不等于授予调用权限。
 async function summary(scope){scope=normalizeScope(scope);const configured=await policy(scope),window=usageWindow({...configured,enabled:true},clock()),row=await repository.read(scope,BUDGETS,window.id),active=await repository.read(scope,ACTIVE,'current');return {enabled:configured.enabled===true,...(row?.data||emptyBudget(window)),inFlight:active?.data.inFlight||0,limits:{callLimit:configured.callLimit??null,tokenLimit:configured.tokenLimit??null,maxConcurrentCalls:configured.maxConcurrentCalls??null}};}
 // 分页只返回计量字段；不保存或返回模型输入输出。
 async function listCalls(scope,{afterSequence=0,limit=100}={}){scope=normalizeScope(scope);const rows=await repository.list(scope,CALLS,{afterSequence,limit});return {items:rows.map(row=>({sequence:row.sequence,...row.data})),afterSequence:rows.at(-1)?.sequence||afterSequence};}
 return {reserve,start,settle,release,recoverInterrupted,reconcile,summary,listCalls};
}
