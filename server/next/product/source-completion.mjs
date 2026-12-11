// 先取得来源和个人两份预留再调用供应商，双范围中断只保守占用，不会因补偿少记调用。
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {normalizeScope} from '../persistence/shared.mjs';
import {modelSourceRef,sourceSubject} from './source-contracts.mjs';
import {UsageError,modelName,callKey} from './usage-contracts.mjs';
// 来源层只由显式宿主策略启用；普通无来源策略路径继续使用原createMeteredCompletion。
export function createSourceMeteredCompletion({service,sourceService,scope,prepare,reserveTokens,idForCall=()=>randomUUID(),clock=()=>performance.now(),onAccountingError}={}){
 scope=normalizeScope(scope);
 if(!service?.reserve||!service?.start||!sourceService?.acquire||typeof sourceService.assertCurrent!=='function'||typeof prepare!=='function'||typeof reserveTokens!=='function'||typeof onAccountingError!=='function')throw new UsageError('MISSING_SOURCE_COMPLETION_PORT','来源计量需要个人预留、冻结授权及错误报告。');
 // 日志仅接收固定分类和调用摘要，日志失败不能丢弃已经返回的模型结果。
 async function report(callId,side){try{await onAccountingError({code:'SOURCE_USAGE_SETTLEMENT_UNCERTAIN',callId:callKey(callId),side});}catch{/* 外部日志不可影响已经完成的模型调用。 */}}
 return async(payload,options={})=>{
  if(options.signal?.aborted)throw options.signal.reason||new UsageError('MODEL_ABORTED_BEFORE_START','本次模型调用已取消。');
  const frozen=await prepare(),source=modelSourceRef(frozen.source);
  if(typeof frozen.assertCurrent!=='function'||typeof frozen.complete!=='function')throw new UsageError('INVALID_FROZEN_SOURCE','本次来源授权不完整。');
  const callId=idForCall(payload),model=modelName(payload?.model),reservedTokens=await reserveTokens(payload);
  let lease,personal=false,sourceAttempted=false,personalAttempted=false,started=clock(),result;
  // 分别结算两个账本；任何一侧失败都会留下核对分类，不把另一侧回执回滚。
  async function settle(input){
   if(lease)try{await sourceService.settle(lease,input);}catch{await report(callId,'source');}
   if(personal)try{await service.settle(scope,{...input,callId});}catch{await report(callId,'personal');}
  }
  try{
   lease=await sourceService.acquire(scope,source,{callId,model,reserveTokens:reservedTokens,signal:options.signal});
   await frozen.assertCurrent();
   const reservation=await service.reserve(scope,{callId,model,reserveTokens:reservedTokens,source,subjectHash:sourceSubject(scope)});
   if(!reservation.created)throw new UsageError('MODEL_CALL_ALREADY_RECORDED','这次模型调用已有记录，未重复提交。');personal=true;
   if(options.signal?.aborted)throw options.signal.reason||new UsageError('MODEL_ABORTED_BEFORE_START','本次模型调用已取消。');
   await frozen.assertCurrent();
   sourceAttempted=true;await sourceService.start(lease);
   personalAttempted=true;await service.start(scope,{callId});
   await sourceService.assertCurrent(lease);
   started=clock();result=await frozen.complete(payload,options);
  }catch(error){
   const code=/^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code||'')?error.code:'MODEL_CALL_FAILED';
   const failure={outcome:'failed',durationMs:Math.max(0,Math.round(clock()-started)),errorCode:code};
   if(lease)try{if(sourceAttempted)await sourceService.settle(lease,failure);else await sourceService.release(lease,'host_cancelled_before_start');}catch{await report(callId,'source');}
   if(personal)try{if(personalAttempted)await service.settle(scope,{...failure,callId});else await service.release(scope,{callId,reason:'host_cancelled_before_start'});}catch{await report(callId,'personal');}
   throw error;
  }
  let actualModel;try{actualModel=modelName(result?.actualModel||result?.model);}catch{/* 未报告模型名称时继续保留未知计价。 */}
  await settle({outcome:'succeeded',durationMs:Math.max(0,Math.round(clock()-started)),...(actualModel?{actualModel}:{}),...(result?.usage?{usage:result.usage}:{})});
  return result;
 };
}
