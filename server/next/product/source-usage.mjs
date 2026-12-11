// 共享来源复用已有用量账本和进程恢复，公平票据与账本都保存在独立来源范围。
import {setTimeout as delay} from 'node:timers/promises';
import {createUsageService} from './usage.mjs';
import {createSourceAdmission} from './source-admission.mjs';
import {modelSourceRef,modelSourceScope,sourceSubject,sourceCallId,sourcePolicy} from './source-contracts.mjs';
import {UsageError} from './usage-contracts.mjs';
// 配置缺失或撤回不回退为无限共享来源。
export function createSourceUsageService({repository,ownerSource,clock=Date.now,policyForSource,priceFor=async()=>null,wait=(ms,signal)=>delay(ms,undefined,{signal})}={}){
 if(typeof policyForSource!=='function'||typeof wait!=='function')throw new UsageError('MISSING_SOURCE_USAGE_PORT','来源计量需要显式策略和等待端口。');
 const admission=createSourceAdmission({repository,ownerSource,clock});
 // 每次预留、排队领取和统计都重新检查宿主策略。
 async function policy(source,{allowDisabled=false}={}){const raw=await policyForSource(source);if(!raw)throw new UsageError('SOURCE_USAGE_NOT_ENABLED','这个模型来源尚未开通共享用量。');const result=sourcePolicy(raw);if(JSON.stringify(result.source)!==JSON.stringify(source)||!allowDisabled&&!result.enabled)throw new UsageError('SOURCE_USAGE_NOT_ENABLED','这个模型来源尚未开通共享用量。');return result;}
 // 临时服务实例不包含共享内存状态，所有互斥仍依赖仓库事务。
 function ledger(source){return createUsageService({repository,ownerSource,clock,priceFor,policyFor:async()=>policy(source,{allowDisabled:true})});}
 // 来源票据和源调用编号同时冻结个人归属，不会因换绑改变旧账本。
 async function acquire(person,rawSource,{callId,model,reserveTokens,signal}){
  const source=modelSourceRef(rawSource),scope=modelSourceScope(source),id=sourceCallId(person,callId),usage=ledger(source),subjectHash=sourceSubject(person),initial=await policy(source);
  await usage.recoverInterrupted(scope);await admission.recover(scope);
  const ticket=await admission.enqueue(scope,{callId:id,subject:subjectHash,policy:initial});let reserved=false;
  try{
   for(;;){if(signal?.aborted)throw signal.reason||new UsageError('MODEL_ABORTED_BEFORE_START','本次模型调用已取消。');const current=await policy(source);await usage.recoverInterrupted(scope);await admission.recover(scope);if(await admission.claim(scope,ticket,current))break;await wait(current.pollMs,signal);}
   if(signal?.aborted)throw signal.reason||new UsageError('MODEL_ABORTED_BEFORE_START','本次模型调用已取消。');
   const current=await policy(source),reservation=await usage.reserve(scope,{callId:id,model,reserveTokens:Math.max(reserveTokens,current.reservationTokens),source,subjectHash});
   if(!reservation.created)throw new UsageError('SOURCE_CALL_ALREADY_RECORDED','这次来源调用已有记录，未重复提交。');reserved=true;
   return {source,scope,callId:id,ticket,usage,call:reservation.call};
  }finally{if(!reserved)await admission.finish(scope,ticket);}
 }
 // 上游提交前再次核对来源是否停用，不能沿用排队时的启用状态。
 async function assertCurrent(lease){await policy(lease.source);}
 // 开始后只允许结算未知或实际结果，不能因为超时释放token。
 async function start(lease){await policy(lease.source);return lease.usage.start(lease.scope,{callId:lease.callId});}
 // 结算完成后才让下一位成员领取，结算失败继续保留资格等待核对。
 async function settle(lease,input){const result=await lease.usage.settle(lease.scope,{...input,callId:lease.callId});await admission.finish(lease.scope,lease.ticket);return result;}
 // 仅释放尚未开始的来源预留；个人预留失败也沿用这条路径。
 async function release(lease,reason){const result=await lease.usage.release(lease.scope,{callId:lease.callId,reason});await admission.finish(lease.scope,lease.ticket);return result;}
 // 宿主可用冻结来源与成员编号读取记录，业务用户不能自行传入来源范围。
 async function summary(raw){const source=modelSourceRef(raw);return ledger(source).summary(modelSourceScope(source));}
 // 来源历史不隐式打开授权，宿主可以分页核对已停用来源的调用。
 async function listCalls(raw,options){const source=modelSourceRef(raw);return ledger(source).listCalls(modelSourceScope(source),options);}
 return {acquire,start,assertCurrent,settle,release,summary,listCalls};
}
